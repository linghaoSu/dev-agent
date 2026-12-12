import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { DiffSnapshot, Evidence, NormalizedReviewView, ValidationIssue } from "../packages/shared/src/index.ts";

import {
  generatedOnlyReviewView,
  hasOnlyGeneratedHunks,
  normalizeReviewView,
  reviewViewStats,
  withReviewGroups,
  validateAdoptedItems,
  type EvidenceCheck,
  type NormalizeReviewViewOptions,
  type ReviewViewContext,
  type ReviewViewVerifier,
} from "../apps/server/src/modules/review-view/normalize.ts";

/**
 * The synthetic review view is the validation baseline:
 * every rule test clones it, breaks exactly one thing, and asserts the rule id
 * and the repaired value.
 */

const sample = JSON.parse(
  readFileSync(new URL("../apps/web/src/views/review/fixtures/sample-review-view.json", import.meta.url), "utf8"),
) as { diff: DiffSnapshot; content: NormalizedReviewView };

// The sample is the *normalized* form; fed back in as agent output, the
// server-owned fields (verification, anchor, hunkCount, groups, groupId) must
// be ignored. Its synthetic 「生成文件」 unit is the server's own (§13.1), so
// the agent's answer is the sample without it.
const sampleRaw = (): any => {
  const raw = structuredClone(sample.content) as any;
  raw.units = raw.units.filter((unit: any) => !unit.synthetic);
  // The agent never sees synthetic units, so its reading order names its own only.
  raw.readingOrder = raw.readingOrder.filter((id: string) => raw.units.some((unit: any) => unit.unitId === id));
  return raw;
};
const diff = (): DiffSnapshot => structuredClone(sample.diff);

const findings = [
  { category: "issue", severity: "medium" },
  { category: "question", severity: "low" },
  { category: "issue", severity: "medium" },
  { category: "suggestion", severity: "low" },
];

function context(overrides: Partial<ReviewViewContext> = {}): ReviewViewContext {
  return {
    generation: 1,
    lifecycle: { status: "OPEN", generation: 1, headSha: sample.diff.headSha },
    findings,
    ...overrides,
  };
}

type Behaviour = EvidenceCheck | "hang";

/** Verifies everything, except ids given a different behaviour. */
function fakeVerifier(overrides: Record<string, Behaviour> = {}): ReviewViewVerifier & { calls: string[] } {
  const calls: string[] = [];
  const check = (evidence: Evidence): Promise<EvidenceCheck> => {
    calls.push(evidence.id);
    const behaviour = overrides[evidence.id] ?? { verified: true };
    return behaviour === "hang" ? new Promise(() => {}) : Promise.resolve(behaviour);
  };
  return { calls, source: check, doc: check, history: check, ticket: check, graph: check, finding: check };
}

async function run(
  mutate: (raw: any) => void = () => {},
  options: { verifier?: ReviewViewVerifier; context?: ReviewViewContext; normalize?: NormalizeReviewViewOptions } = {},
) {
  const raw = sampleRaw();
  mutate(raw);
  return normalizeReviewView(raw, diff(), options.context ?? context(), options.verifier ?? fakeVerifier(), options.normalize);
}

const rules = (issues: ValidationIssue[]): string[] => issues.map((issue) => issue.rule);
const unit = (content: NormalizedReviewView | undefined, unitId: string) => content!.units.find((item) => item.unitId === unitId)!;
const withoutServerFields = ({ verification: _v, verificationNote: _n, anchor: _a, ...item }: any) => item;

describe("normalizeReviewView: sample view", () => {
  it("reproduces the design sample exactly, including its one unverified evidence", async () => {
    const e13 = sample.content.evidence.find((item) => item.id === "e13")!;
    const result = await run(() => {}, { verifier: fakeVerifier({ e13: { verified: false, note: e13.verificationNote! } }) });
    expect(result.status).toBe("READY");
    expect(result.validation).toEqual({
      fatal: [],
      repairs: [],
      warnings: [{ rule: "V4.unverified", path: "evidence[13]", message: `e13 未通过核实：${e13.verificationNote}` }],
    });
    expect(result.content).toEqual(sample.content);
  });

  it("turns the design sample into a READY view with no repairs", async () => {
    const result = await run();
    expect(result.status).toBe("READY");
    expect(result.validation).toEqual({ fatal: [], repairs: [], warnings: [] });
    expect(result.content!.units).toEqual(sample.content.units);
    expect(result.content!.evidence.map(withoutServerFields)).toEqual(sample.content.evidence.map(withoutServerFields));
    expect(result.content!.evidence.every((item) => item.verification === (item.kind === "gap" ? "not_applicable" : "verified"))).toBe(true);
  });

  it("computes anchors for source and graph evidence that lands in the diff", async () => {
    const { content } = await run();
    const anchor = (id: string) => content!.evidence.find((item) => item.id === id)!.anchor;
    // Source: the first added line in the range.
    expect(anchor("e1")).toEqual({ hunkId: "f3.h1", newLine: 21 });
    expect(anchor("e8")).toEqual({ hunkId: "f1.h1", newLine: 29 });
    // Graph: the first caller that falls on a diff line (revoke.ts:21).
    expect(anchor("e7")).toEqual({ hunkId: "f3.h1", newLine: 21 });
    // No caller of e12 is in the diff; history evidence never has an anchor.
    expect(anchor("e12")).toBeUndefined();
    expect(anchor("e3")).toBeUndefined();
  });

  it("reads the JSON after a prose preface in the final message", async () => {
    const message = `审查视图如下：\n\n${JSON.stringify(sampleRaw())}`;
    const result = await normalizeReviewView(message, diff(), context(), fakeVerifier());
    expect(result.status).toBe("READY");
  });

  it("never verifies gap evidence", async () => {
    const verifier = fakeVerifier();
    await run(() => {}, { verifier });
    expect(verifier.calls).not.toContain("e10");
    expect(verifier.calls).toHaveLength(sample.content.evidence.length - 1);
  });

  it("summarises the view for stats", async () => {
    const { content } = await run();
    // changedLines is the diff's additions + deletions (13+3+6+7+4+6+3+12); the
    // sample's own `view.stats.changedLines: 61` does not match its diff.
    expect(reviewViewStats(content!, diff())).toEqual({
      units: 6, humanUnits: 5, hunks: 9, changedLines: 54, evidence: 14, unverified: 0,
    });
  });
});

describe("normalizeReviewView: V1 structure", () => {
  it("V1.parse: a final message without a JSON object fails", async () => {
    const result = await normalizeReviewView("我已经完成审查，但没有输出 JSON。", diff(), context(), fakeVerifier());
    expect(result.status).toBe("FAILED");
    expect(rules(result.validation.fatal)).toEqual(["V1.parse"]);
    expect(result.content).toBeUndefined();
  });

  // The agent's final message on sample-console !698 (view task 218d44c8): `batch` never closed after its summary, so every
  // top-level field landed inside it and the outer object lacks its last `}`.
  const unclosedBatch = (prefix = '{"schemaVersion":1,"batch":') => {
    const { schemaVersion: _version, batch, ...rest } = sampleRaw();
    return `${prefix}${JSON.stringify({ ...batch, ...rest })}`;
  };

  it("V1.parse: restores a batch the agent never closed after its summary, and records the repair", async () => {
    const message = unclosedBatch();
    expect(() => JSON.parse(message)).toThrow();
    const expected = await run();
    const result = await normalizeReviewView(message, diff(), context(), fakeVerifier());
    expect(result.status).toBe("READY");
    expect(result.validation.fatal).toEqual([]);
    expect(result.validation.repairs).toEqual([expect.objectContaining({ rule: "V1.parse", path: "batch" })]);
    expect(result.validation.warnings).toEqual(expected.validation.warnings);
    expect(result.content).toEqual(expected.content);
    // Whitespace between the tokens of the prefix is allowed too.
    const spaced = await normalizeReviewView(unclosedBatch('{ "schemaVersion": 1,\n  "batch": '), diff(), context(), fakeVerifier());
    expect(spaced.status).toBe("READY");
  });

  it("V1.parse: an object nested in an outer object that never closed fails as incomplete JSON, not as a schema mismatch", async () => {
    for (const message of [
      unclosedBatch('{"schemaVersion":1,"view":'),
      unclosedBatch('审查视图如下：{"schemaVersion":1,"batch":'),
      unclosedBatch('{"schemaVersion":2,"batch":'),
    ]) {
      const result = await normalizeReviewView(message, diff(), context(), fakeVerifier());
      expect(result.status, message.slice(0, 40)).toBe("FAILED");
      expect(result.validation.fatal, message.slice(0, 40)).toEqual([
        { rule: "V1.parse", path: "", message: expect.stringContaining("最终消息的 JSON 没有闭合，结构不完整") },
      ]);
      expect(result.validation.repairs).toEqual([]);
    }
    // The nested object lacks a string summary: not the known shape either.
    const { schemaVersion: _version, batch, ...rest } = sampleRaw();
    const noSummary = `{"schemaVersion":1,"batch":${JSON.stringify({ title: batch.title, ...rest })}`;
    const result = await normalizeReviewView(noSummary, diff(), context(), fakeVerifier());
    expect(result.validation.fatal).toEqual([expect.objectContaining({ rule: "V1.parse", message: expect.stringContaining("没有闭合") })]);
  });

  it("V1.parse: a truncated answer with no complete object fails as incomplete JSON; a message with no JSON at all keeps its own reason", async () => {
    const whole = JSON.stringify(sampleRaw());
    // Cut inside the units: no candidate object parses, and the message leaves the outer object open.
    const truncated = whole.slice(0, whole.indexOf('"evidence"'));
    const result = await normalizeReviewView(truncated, diff(), context(), fakeVerifier());
    expect(result.status).toBe("FAILED");
    expect(result.validation.fatal).toEqual([
      { rule: "V1.parse", path: "", message: "最终消息的 JSON 没有闭合，结构不完整：找不到一个完整的审查视图 JSON 对象。" },
    ]);
    const prose = await normalizeReviewView("我已经完成审查，但没有输出 JSON。", diff(), context(), fakeVerifier());
    expect(prose.validation.fatal).toEqual([{ rule: "V1.parse", path: "", message: "最终消息里找不到审查视图 JSON 对象。" }]);
  });

  it("V1.parse: a whole view (its own schemaVersion) after a preface quoting an unclosed fragment is read unchanged", async () => {
    const expected = await run();
    const message = `输出以 {"schemaVersion":1,"batch":{ 开头，完整内容如下：\n\n${JSON.stringify(sampleRaw())}`;
    const result = await normalizeReviewView(message, diff(), context(), fakeVerifier());
    expect(result.status).toBe("READY");
    expect(result.validation).toEqual(expected.validation);
    expect(result.content).toEqual(expected.content);
  });

  it("V1.parse: a well-formed message, whole or after a prose preface that mentions JSON, is read unchanged", async () => {
    const expected = await run();
    for (const message of [
      JSON.stringify(sampleRaw()),
      `审查视图如下（示例 {"a": "{"} 已闭合）：\n\n${JSON.stringify(sampleRaw())}`,
    ]) {
      const result = await normalizeReviewView(message, diff(), context(), fakeVerifier());
      expect(result.status).toBe("READY");
      expect(result.validation).toEqual(expected.validation);
      expect(result.content).toEqual(expected.content);
    }
  });

  it("V1.schema: missing units or a wrong type fails", async () => {
    const missing = await run((raw) => delete raw.units);
    expect(missing.status).toBe("FAILED");
    expect(missing.validation.fatal).toEqual([expect.objectContaining({ rule: "V1.schema", path: "units" })]);

    const badTitle = await run((raw) => { raw.units[0].title = 5; });
    expect(badTitle.validation.fatal).toEqual([expect.objectContaining({ rule: "V1.schema", path: "units[0].title" })]);
  });

  it("V1.schema: accepts explicitly empty narrative arrays", async () => {
    const result = await run((raw) => {
      raw.units[0].narrative.facts = [];
      raw.units[0].narrative.guided = [];
    });
    expect(result.status).toBe("READY");
    expect(unit(result.content, "u1").narrative).toMatchObject({ facts: [], guided: [] });
  });

  it.each(["facts", "briefed", "explained", "guided"])("V1.schema: rejects a missing %s narrative array", async (depth) => {
    const result = await run((raw) => delete raw.units[0].narrative[depth]);
    expect(result.status).toBe("FAILED");
    expect(result.content).toBeUndefined();
    expect(result.validation.fatal).toEqual([expect.objectContaining({ rule: "V1.schema", path: `units[0].narrative.${depth}` })]);
  });

  it("V1.version: only schemaVersion 1 is accepted", async () => {
    const result = await run((raw) => { raw.schemaVersion = 2; });
    expect(result.status).toBe("FAILED");
    expect(rules(result.validation.fatal)).toEqual(["V1.version"]);
  });

  it("V1.size: a payload over 256 KB fails", async () => {
    const result = await run((raw) => { raw.batch.summary = "长".repeat(100_000); });
    expect(result.status).toBe("FAILED");
    expect(rules(result.validation.fatal)).toEqual(["V1.size"]);
  });

  it("V1.len: over-long text is cut with an ellipsis and over-long arrays lose their tail", async () => {
    const result = await run((raw) => {
      raw.batch.title = "标".repeat(80);
      raw.units[0].narrative.facts = [{ text: "甲".repeat(100), evidenceId: "e1" }, { text: "乙".repeat(100) }, { text: "丙" }];
      raw.units[2].keyLines = Array.from({ length: 9 }, () => structuredClone(raw.units[2].keyLines[0]));
    });
    expect(result.status).toBe("READY");
    expect(result.validation.repairs).toEqual([
      expect.objectContaining({ rule: "V1.len", path: "batch.title" }),
      expect.objectContaining({ rule: "V1.len", path: "units[0].narrative.facts" }),
      expect.objectContaining({ rule: "V1.len", path: "units[2].keyLines" }),
    ]);
    expect(result.content!.batch.title).toBe(`${"标".repeat(59)}…`);
    const facts = unit(result.content, "u1").narrative.facts;
    expect(facts).toEqual([{ text: "甲".repeat(100), evidenceId: "e1" }, { text: `${"乙".repeat(49)}…` }]);
    expect(unit(result.content, "u3").keyLines).toHaveLength(8);
  });

  it("V1.id: duplicate unit, evidence and conflict ids keep the first", async () => {
    const result = await run((raw) => {
      raw.units.push({ ...structuredClone(raw.units[4]), hunkIds: ["f6.h1"], title: "重复的单元" });
      raw.evidence.push({ id: "e1", kind: "gap", label: "重复", description: "重复的证据" });
      raw.units[1].conflicts = [structuredClone(raw.units[0].conflicts[0])];
    });
    expect(rules(result.validation.repairs)).toEqual(["V1.id", "V1.id", "V1.id"]);
    expect(result.content!.units.filter((item) => item.unitId === "u5")).toHaveLength(1);
    expect(unit(result.content, "u5").title).toBe(unit(sample.content, "u5").title);
    expect(result.content!.evidence.find((item) => item.id === "e1")!.kind).toBe("source");
    expect(unit(result.content, "u2").conflicts).toEqual([]);
  });
});

describe("normalizeReviewView: V2 coverage", () => {
  it("V2.unknown_hunk: hunk ids missing from the diff are removed", async () => {
    const result = await run((raw) => { raw.units[0].hunkIds.push("f99.h1"); });
    expect(result.validation.repairs).toEqual([expect.objectContaining({ rule: "V2.unknown_hunk", path: "units[0].hunkIds" })]);
    expect(unit(result.content, "u1").hunkIds).toEqual(["f3.h1", "f2.h1", "f7.h1"]);
  });

  it("V2.duplicate_hunk: a hunk claimed twice stays with the first unit", async () => {
    const result = await run((raw) => { raw.units[1].hunkIds.push("f3.h1"); });
    expect(rules(result.validation.repairs)).toEqual(["V2.duplicate_hunk"]);
    expect(unit(result.content, "u2").hunkIds).toEqual(["f4.h1", "f4.h2"]);
    expect(unit(result.content, "u2").hunkCount).toBe(2);
  });

  it("V2.empty_unit: a unit left without hunks is deleted", async () => {
    const result = await run((raw) => { raw.units[4].hunkIds = ["f6.h1"]; raw.units[3].hunkIds = ["f5.h1", "f6.h1"]; });
    expect(rules(result.validation.repairs)).toEqual(["V2.duplicate_hunk", "V2.empty_unit"]);
    expect(result.content!.units.map((item) => item.title)).not.toContain("撤销用例与 404 辅助函数");
  });

  it("V2.unassigned: unplaced code goes to a synthetic human unit", async () => {
    const result = await run((raw) => { raw.units[0].hunkIds = ["f3.h1", "f2.h1"]; });
    expect(rules(result.validation.repairs)).toEqual(["V2.unassigned"]);
    // The generated-files unit always comes last.
    const synthetic = result.content!.units.at(-2)!;
    expect(synthetic).toMatchObject({
      unitId: "u6",
      title: "未归类变更",
      tier: "human",
      synthetic: true,
      hunkIds: ["f7.h1"],
      hunkCount: 1,
      suggestion: { verdict: "needs_decision", items: [], findingIndexes: [] },
    });
  });

  it("files generated hunks into a synthetic static unit by design, without a repair (§13.1)", async () => {
    const result = await run();
    expect(result.validation.repairs).toEqual([]);
    expect(result.content!.units.at(-1)).toMatchObject({
      unitId: "u6",
      title: "生成文件",
      tier: "static",
      synthetic: true,
      hunkIds: ["f8.h1"],
      suggestion: { verdict: "approve", items: [] },
    });
  });

  it("V2.generated_hunk: a generated hunk the agent claims anyway moves to the generated-files unit", async () => {
    const result = await run((raw) => { raw.units[4].hunkIds.push("f8.h1"); });
    expect(result.validation.repairs).toEqual([expect.objectContaining({ rule: "V2.generated_hunk", path: "units[4].hunkIds" })]);
    expect(unit(result.content, "u5").hunkIds).toEqual(["f6.h1"]);
    expect(result.content!.units.at(-1)).toMatchObject({ title: "生成文件", hunkIds: ["f8.h1"] });
  });

  it("V2.fatal ignores generated lines: a large generated file cannot fail the view", async () => {
    const big = diff();
    const generatedHunk = big.files.find((file) => file.generated)!.hunks[0]!;
    generatedHunk.lines = Array.from({ length: 5000 }, (_, index) => ({ kind: "add" as const, newLine: index + 1, text: `// ${index}` }));
    const result = await normalizeReviewView(sampleRaw(), big, context(), fakeVerifier());
    expect(result.status).toBe("READY");
  });

  it("V2.fatal: more than half of the changed code lines unassigned fails the view", async () => {
    const result = await run((raw) => { raw.units = [raw.units[3]]; });
    expect(result.status).toBe("FAILED");
    expect(rules(result.validation.fatal)).toEqual(["V2.fatal"]);
    expect(result.content).toBeUndefined();
  });
});

describe("normalizeReviewView: tier (§18.12.4)", () => {
  it("ignores the agent's tier and tierReason: every agent unit is human, silently", async () => {
    const result = await run((raw) => {
      raw.units[4].tier = "static";
      raw.units[3].tier = "agentic";
      raw.units[3].tierReason = "无需人工审阅。";
      raw.units[2].tier = "urgent";
      delete raw.units[1].tier;
      delete raw.units[1].tierReason;
    });
    expect(result.status).toBe("READY");
    expect(result.validation.repairs).toEqual([]);
    expect(result.content!.units.filter((item) => !item.synthetic).map((item) => [item.tier, item.tierReason])).toEqual(
      Array.from({ length: 5 }, () => ["human", ""]),
    );
  });

  it("drops an agent unit made only of generated hunks; the server's static unit takes them", async () => {
    const result = await run((raw) => {
      raw.units.push({ ...structuredClone(raw.units[4]), unitId: "u9", tier: "human", hunkIds: ["f8.h1"] });
    });
    expect(rules(result.validation.repairs)).toEqual(["V2.generated_hunk", "V2.empty_unit"]);
    expect(result.content!.units.map((item) => item.unitId)).not.toContain("u9");
    expect(result.content!.units.at(-1)).toMatchObject({ tier: "static", synthetic: true, hunkIds: ["f8.h1"] });
  });
});

describe("normalizeReviewView: V4 evidence verification", () => {
  it("V4.unverified: failed evidence is kept, marked unverified, and explained", async () => {
    const result = await run(() => {}, { verifier: fakeVerifier({ e13: { verified: false, note: "行号超出文件范围" } }) });
    expect(result.status).toBe("READY");
    expect(result.validation.warnings).toEqual([
      { rule: "V4.unverified", path: "evidence[13]", message: "e13 未通过核实：行号超出文件范围" },
    ]);
    expect(result.content!.evidence[13]).toMatchObject({ id: "e13", verification: "unverified", verificationNote: "行号超出文件范围" });
  });

  it("V4.unverified: evidence still pending when the budget runs out is recorded as a timeout", async () => {
    const result = await run(() => {}, {
      verifier: fakeVerifier({ e11: "hang" }),
      normalize: { verificationBudgetMs: 30 },
    });
    expect(result.content!.evidence.find((item) => item.id === "e11")).toMatchObject({
      verification: "unverified",
      verificationNote: "核实超时",
    });
  });

  it("V4.callers: more than 20 graph callers are cut to 20", async () => {
    const result = await run((raw) => {
      const graph = raw.evidence.find((item: any) => item.id === "e12");
      graph.callers = Array.from({ length: 25 }, (_, index) => ({ path: "internal/index/sync.go", line: index + 1 }));
    });
    expect(result.validation.repairs).toEqual([expect.objectContaining({ rule: "V4.callers", path: "evidence[12].callers" })]);
    expect((result.content!.evidence[12] as any).callers).toHaveLength(20);
  });
});

describe("normalizeReviewView: V5 claims match evidence", () => {
  it("V5.downgrade: done / not_done without verified evidence becomes no_evidence", async () => {
    const result = await run(() => {}, { verifier: fakeVerifier({ e8: { verified: false, note: "x" } }) });
    expect(result.validation.repairs).toEqual([
      expect.objectContaining({ rule: "V5.downgrade", path: "units[2].criteria.items[0]" }),
    ]);
    const items = unit(result.content, "u3").criteria!.items;
    expect(items[0]).toMatchObject({
      status: "no_evidence",
      detail: `（证据未核实）${unit(sample.content, "u3").criteria!.items[0]!.detail}`,
    });
    // e9 and e11 still verify, so the not_done item stands.
    expect(items[1]!.status).toBe("not_done");
  });

  it("V5.downgrade: gap evidence alone does not support a done item", async () => {
    const result = await run((raw) => { raw.units[2].criteria.items[0].evidenceIds = ["e10"]; });
    expect(rules(result.validation.repairs)).toEqual(["V5.downgrade"]);
  });

  it("V5.conflict: a side with unverified or wrong-kind evidence removes the conflict", async () => {
    const unverified = await run(() => {}, { verifier: fakeVerifier({ e3: { verified: false, note: "x" } }) });
    expect(unverified.validation.repairs).toEqual([expect.objectContaining({ rule: "V5.conflict", path: "units[0].conflicts[0]" })]);
    expect(unit(unverified.content, "u1").conflicts).toEqual([]);

    const wrongKind = await run((raw) => { raw.units[0].conflicts[0].sides[1].evidenceId = "e1"; });
    expect(rules(wrongKind.validation.repairs)).toEqual(["V5.conflict"]);
  });

  it("V5.blast: a risk without verified graph or source evidence drops to warn", async () => {
    const result = await run(() => {}, { verifier: fakeVerifier({ e12: { verified: false, note: "x" } }) });
    expect(result.validation.repairs).toEqual([expect.objectContaining({ rule: "V5.blast", path: "units[2].blastRadius[0].level" })]);
    expect(unit(result.content, "u3").blastRadius[0]!.level).toBe("warn");
  });
});

describe("normalizeReviewView: V6 references", () => {
  it("V6.dangling: unknown evidence ids and finding indexes are dropped", async () => {
    const result = await run((raw) => {
      raw.units[3].narrative.explained[1].evidenceId = "e14";
      raw.units[1].blastRadius[0].evidenceIds.push("e99");
      raw.units[2].suggestion.items[0].findingIndexes.push(9);
    });
    expect(result.validation.repairs).toEqual([
      expect.objectContaining({ rule: "V6.dangling", path: "units[1].blastRadius[0].evidenceIds" }),
      expect.objectContaining({ rule: "V6.dangling", path: "units[2].suggestion.items[0].findingIndexes" }),
      expect.objectContaining({ rule: "V6.dangling", path: "units[3].narrative.explained[1]" }),
    ]);
    expect(unit(result.content, "u4").narrative.explained[1]).toEqual({ text: unit(sample.content, "u4").narrative.explained[1]!.text });
    expect(unit(result.content, "u2").blastRadius[0]!.evidenceIds).toEqual(["e7"]);
    expect(unit(result.content, "u3").suggestion.items[0]!.findingIndexes).toEqual([2]);
    expect(unit(result.content, "u3").suggestion.findingIndexes).toEqual([2, 3]);
  });

  it("rebuilds the unit's findingIndexes as the ordered, de-duplicated union of its items'", async () => {
    const result = await run((raw) => {
      raw.units[2].suggestion.items[0].findingIndexes = [3, 2];
      raw.units[2].suggestion.items[1].findingIndexes = [2, 0];
      raw.units[2].suggestion.findingIndexes = [1];
    });
    expect(result.validation.repairs).toEqual([]);
    expect(unit(result.content, "u3").suggestion.findingIndexes).toEqual([3, 2, 0]);
  });

  it("drops unit-level finding links the agent gave without any item carrying them", async () => {
    const result = await run((raw) => {
      raw.units[1].suggestion.items[0].findingIndexes = [];
      raw.units[1].suggestion.findingIndexes = [1];
    });
    expect(unit(result.content, "u2").suggestion.findingIndexes).toEqual([]);
  });

  it("defaults a suggestion item's missing findingIndexes to []", async () => {
    const result = await run((raw) => { delete raw.units[0].suggestion.items[1].findingIndexes; });
    expect(result.status).toBe("READY");
    expect(unit(result.content, "u1").suggestion.items[1]!.findingIndexes).toEqual([]);
  });

  it("V6.orphan: an uncited gap is removed, other uncited evidence is kept", async () => {
    const result = await run((raw) => {
      raw.evidence.push({ id: "g1", kind: "gap", label: "Gap", description: "没人引用" });
      raw.evidence.push({ id: "s1", kind: "source", label: "Source", path: "src/demo/part-375.ts", startLine: 1 });
    });
    expect(result.validation.repairs).toEqual([expect.objectContaining({ rule: "V6.orphan", path: "evidence[14]" })]);
    expect(result.content!.evidence.map((item) => item.id)).toContain("s1");
    expect(result.content!.evidence.map((item) => item.id)).not.toContain("g1");
  });

  it("V6.orphan: a gap only cited by a removed conflict is swept too", async () => {
    const result = await run((raw) => {
      raw.evidence.push({ id: "g1", kind: "gap", label: "Gap", description: "只被冲突引用" });
      raw.units[0].conflicts[0].sides[1].evidenceId = "g1";
    });
    expect(rules(result.validation.repairs)).toEqual(["V5.conflict", "V6.orphan"]);
  });
});

describe("normalizeReviewView: V7 anchors", () => {
  it("V7.anchor: key lines and conflicts outside the unit's hunks are removed, a flow loses its anchor", async () => {
    const result = await run((raw) => {
      raw.units[0].keyLines[0].line = 99;
      raw.units[0].conflicts[0].anchor = { path: "src/demo/part-373.go", line: 29 };
      raw.units[2].flow.anchor.endLine = 50;
    });
    expect(result.validation.repairs).toEqual([
      expect.objectContaining({ rule: "V7.anchor", path: "units[0].keyLines[0]" }),
      expect.objectContaining({ rule: "V7.anchor", path: "units[0].conflicts[0].anchor" }),
      expect.objectContaining({ rule: "V7.anchor", path: "units[2].flow.anchor" }),
    ]);
    expect(unit(result.content, "u1").keyLines.map((keyLine) => keyLine.line)).toEqual([43]);
    expect(unit(result.content, "u1").conflicts).toEqual([]);
    expect(unit(result.content, "u3").flow).not.toHaveProperty("anchor");
    expect(unit(result.content, "u3").flow!.subject).toBe(unit(sample.content, "u3").flow!.subject);
  });

  it("V7.code: the key line text is replaced with headSha's and a mismatch is a warning", async () => {
    const [first, second] = unit(sample.content, "u3").keyLines;
    const result = await run((raw) => {
      raw.units[2].keyLines[0].code = `${first!.code} // changed`;
      raw.units[2].keyLines[1].code = second!.code.replace(/\s+/g, "   ");
    });
    expect(result.validation.repairs).toEqual([]);
    expect(result.validation.warnings).toEqual([expect.objectContaining({ rule: "V7.code", path: "units[2].keyLines[0].code" })]);
    expect(unit(result.content, "u3").keyLines[0]!.code).toBe(first!.code);
    expect(unit(result.content, "u3").keyLines[1]!.code).toBe(second!.code);
  });
});

describe("normalizeReviewView: V7.at doc / gap pins", () => {
  it("keeps an `at` on a line of a citing unit and turns it into the anchor", async () => {
    const result = await run((raw) => {
      raw.evidence.find((item: any) => item.id === "e11").at = { path: "src/demo/part-373.go", line: 34 };
    });
    expect(result.validation.repairs).toEqual([]);
    const evidence = (id: string) => result.content!.evidence.find((item) => item.id === id) as any;
    expect(evidence("e10")).toMatchObject({ at: { path: "src/demo/part-373.go", line: 29 }, anchor: { hunkId: "f1.h1", newLine: 29 } });
    expect(evidence("e11")).toMatchObject({ at: { path: "src/demo/part-373.go", line: 34 }, anchor: { hunkId: "f1.h1", newLine: 34 } });
  });

  it("accepts the line of any citing unit when several cite the evidence", async () => {
    const result = await run((raw) => {
      raw.units[0].narrative.guided.push({ text: "没有测试。", evidenceId: "e10" });
      raw.evidence.find((item: any) => item.id === "e10").at = { path: "src/demo/part-375.ts", line: 23 };
    });
    expect(result.validation.repairs).toEqual([]);
    expect(result.content!.evidence.find((item) => item.id === "e10")!.anchor).toEqual({ hunkId: "f3.h1", newLine: 23 });
  });

  it("V7.at: a line outside every citing unit's hunks loses its `at` and anchor", async () => {
    const result = await run((raw) => {
      // u1's hunk, but only u3 cites e10.
      raw.evidence.find((item: any) => item.id === "e10").at = { path: "src/demo/part-375.ts", line: 23 };
    });
    expect(result.validation.repairs).toEqual([expect.objectContaining({ rule: "V7.at", path: "evidence[10].at" })]);
    const e10 = result.content!.evidence.find((item) => item.id === "e10")!;
    expect(e10).not.toHaveProperty("at");
    expect(e10).not.toHaveProperty("anchor");
  });

  it("V7.at: an uncited doc evidence cannot keep its `at`", async () => {
    const result = await run((raw) => {
      raw.evidence.push({ id: "d2", kind: "doc", label: "Doc", path: "README.md", quote: "x", at: { path: "src/demo/part-373.go", line: 29 } });
    });
    expect(result.validation.repairs).toEqual([expect.objectContaining({ rule: "V7.at", path: "evidence[14].at" })]);
  });
});

describe("normalizeReviewView: V8 suggestion consistency", () => {
  it("V8.verdict: approve with a not_done criterion becomes request_changes", async () => {
    const result = await run((raw) => { raw.units[2].suggestion.verdict = "approve"; raw.units[2].suggestion.items = []; });
    // Without items, request_changes is not allowed either; an open criterion makes it needs_decision.
    expect(rules(result.validation.repairs)).toEqual(["V8.verdict", "V8.items"]);
    expect(rules(result.validation.warnings)).toEqual(["V8.items"]);
    expect(unit(result.content, "u3").suggestion.verdict).toBe("needs_decision");
  });

  it("V8.verdict: approve with an undecided conflict becomes needs_decision and the unit human", async () => {
    const result = await run((raw) => {
      raw.units[0].conflicts[0].current = null;
      raw.units[0].suggestion = { verdict: "approve", items: [], findingIndexes: [] };
      raw.units[0].tier = "suggested";
    });
    expect(rules(result.validation.repairs)).toEqual(["V8.verdict"]);
    expect(unit(result.content, "u1")).toMatchObject({ tier: "human", suggestion: { verdict: "needs_decision" } });
  });

  it("V8.items: approve with items becomes request_changes", async () => {
    const result = await run((raw) => { raw.units[3].suggestion.items = [{ text: "加缓存失效通知。", evidenceIds: [] }]; });
    // u4 says clean; the verdict V8 forced makes that a contradiction (V19).
    expect(result.validation.repairs).toEqual([
      expect.objectContaining({ rule: "V8.items", path: "units[3].suggestion.verdict" }),
      expect.objectContaining({ rule: "V19.contradiction", path: "units[3].selfAssessment.level" }),
    ]);
    expect(unit(result.content, "u4").suggestion).toMatchObject({ verdict: "request_changes", items: [{ itemId: "u4.s1" }] });
  });

  it("V8.items: request_changes without items becomes approve, with a warning", async () => {
    const result = await run((raw) => { raw.units[4].suggestion.verdict = "request_changes"; });
    expect(rules(result.validation.repairs)).toEqual(["V8.items"]);
    expect(rules(result.validation.warnings)).toEqual(["V8.items"]);
    expect(unit(result.content, "u5").suggestion.verdict).toBe("approve");
  });

  it("rewrites suggestion item ids to <unitId>.s<n>, discarding the agent's", async () => {
    const result = await run((raw) => {
      raw.units[0].suggestion.items[0].itemId = "whatever";
      delete raw.units[0].suggestion.items[1].itemId;
    });
    expect(unit(result.content, "u1").suggestion.items.map((item) => item.itemId)).toEqual(["u1.s1", "u1.s2"]);
    expect(result.validation.repairs).toEqual([]);
  });
});

describe("normalizeReviewView: V19 self-assessment (§18.12.3)", () => {
  const assessment = (result: Awaited<ReturnType<typeof run>>, unitId: string) => unit(result.content, unitId).selfAssessment;

  it("keeps a well-founded self-assessment as given, and server units have none", async () => {
    const result = await run();
    expect(assessment(result, "u3")).toEqual({ level: "defect", reason: expect.any(String), evidenceIds: [] });
    expect(assessment(result, "u5")).toMatchObject({ level: "clean" });
    expect(assessment(result, "u5")!.adjusted).toBeUndefined();
    expect(assessment(result, "u6")).toBeUndefined();
  });

  it("V19.missing: no or a malformed self-assessment becomes concern, marked as the server's", async () => {
    const result = await run((raw) => {
      delete raw.units[4].selfAssessment;
      raw.units[3].selfAssessment = { level: "fine", reason: "看过了。" };
    });
    expect(result.status).toBe("READY");
    expect(result.validation.repairs).toEqual([
      expect.objectContaining({ rule: "V19.missing", path: "units[3].selfAssessment" }),
      expect.objectContaining({ rule: "V19.missing", path: "units[4].selfAssessment" }),
    ]);
    expect(assessment(result, "u5")).toEqual({
      level: "concern",
      reason: "agent 没有给出自评，按『觉得有问题』处理。",
      evidenceIds: [],
      adjusted: { from: null, reasons: ["agent 没有给出自评"] },
    });
  });

  it("V19.basis: clean with neither a reason nor verified evidence becomes concern", async () => {
    const result = await run((raw) => { raw.units[4].selfAssessment = { level: "clean", reason: "  ", evidenceIds: [] }; });
    expect(rules(result.validation.repairs)).toEqual(["V19.basis"]);
    expect(assessment(result, "u5")).toMatchObject({
      level: "concern",
      reason: "agent 没有说明理由。",
      adjusted: { from: "clean", reasons: [expect.stringContaining("没有理由")] },
    });
  });

  it("V19.basis: verified evidence alone carries a clean; unverified evidence does not", async () => {
    const backed = await run((raw) => { raw.units[4].selfAssessment = { level: "clean", reason: "", evidenceIds: ["e13"] }; });
    expect(backed.validation.repairs).toEqual([]);
    expect(assessment(backed, "u5")).toEqual({ level: "clean", reason: "", evidenceIds: ["e13"] });

    const unbacked = await run(
      (raw) => { raw.units[4].selfAssessment = { level: "clean", reason: "", evidenceIds: ["e13"] }; },
      { verifier: fakeVerifier({ e13: { verified: false, note: "行号超出文件范围" } }) },
    );
    expect(rules(unbacked.validation.repairs)).toEqual(["V19.basis"]);
    expect(assessment(unbacked, "u5")!.level).toBe("concern");
  });

  it("V19.basis: a concern without a reason keeps its level, gets a stand-in reason and a warning", async () => {
    const result = await run((raw) => { raw.units[1].selfAssessment = { level: "concern", reason: "", evidenceIds: [] }; });
    expect(result.validation.repairs).toEqual([]);
    expect(result.validation.warnings).toEqual([expect.objectContaining({ rule: "V19.basis", path: "units[1].selfAssessment.reason" })]);
    expect(assessment(result, "u2")).toEqual({ level: "concern", reason: "agent 没有说明理由。", evidenceIds: [] });
  });

  it("V19.defect: a defect with nothing checkable becomes concern", async () => {
    const result = await run((raw) => { raw.units[1].selfAssessment = { level: "defect", reason: "我确定这里错了。", evidenceIds: [] }; });
    // u2 links finding #1 through its suggestion — that is checkable. Unlink it.
    expect(assessment(result, "u2")!.level).toBe("defect");

    const unfounded = await run((raw) => {
      raw.units[1].selfAssessment = { level: "defect", reason: "我确定这里错了。", evidenceIds: ["e99"] };
      raw.units[1].suggestion.items.forEach((item: any) => { item.findingIndexes = []; });
    });
    expect(rules(unfounded.validation.repairs)).toEqual(["V19.refs", "V19.defect"]);
    expect(assessment(unfounded, "u2")).toMatchObject({
      level: "concern",
      reason: "我确定这里错了。",
      evidenceIds: [],
      adjusted: { from: "defect", reasons: [expect.stringContaining("没有可核实的依据")] },
    });
  });

  it("V19.defect: verified non-gap evidence or a not_done criterion is enough", async () => {
    const byEvidence = await run((raw) => {
      raw.units[1].selfAssessment = { level: "defect", reason: "权限放宽到了所有成员。", evidenceIds: ["e4"] };
      raw.units[1].suggestion.items.forEach((item: any) => { item.findingIndexes = []; });
    });
    expect(byEvidence.validation.repairs).toEqual([]);
    expect(assessment(byEvidence, "u2")!.level).toBe("defect");

    // u3 has a not_done criterion; without its finding links it is still founded.
    const byCriterion = await run((raw) => { raw.units[2].suggestion.items.forEach((item: any) => { item.findingIndexes = []; }); });
    expect(assessment(byCriterion, "u3")!.level).toBe("defect");
  });

  it("V19.contradiction: a clean that the unit's facts contradict becomes concern, every fact recorded", async () => {
    const serious = [...findings];
    serious[2] = { category: "bug", severity: "HIGH" };
    const result = await run((raw) => {
      // u3: not_done criterion, risk-level blast item, request_changes, serious finding #2.
      raw.units[2].selfAssessment = { level: "clean", reason: "看过了，没问题。", evidenceIds: [] };
      raw.units[2].risks = [{ kind: "race", note: "并发重试", evidenceIds: ["e13"] }];
    }, { context: context({ findings: serious }) });
    expect(rules(result.validation.repairs)).toEqual(["V19.contradiction"]);
    expect(assessment(result, "u3")).toEqual({
      level: "concern",
      reason: "看过了，没问题。",
      evidenceIds: [],
      adjusted: {
        from: "clean",
        reasons: [
          "有 1 条未完成的验收项",
          "有风险标签 race",
          "有 1 条 risk 级别的影响",
          "建议是「要修改」",
          "关联了 critical / high 级别的问题（review 发现 #2）",
        ],
      },
    });
  });

  it("V19.contradiction: an undecided conflict or needs_decision contradicts clean too", async () => {
    const result = await run((raw) => {
      raw.units[0].conflicts[0].current = null;
      raw.units[0].selfAssessment = { level: "clean", reason: "两边都看过。", evidenceIds: [] };
    });
    expect(assessment(result, "u1")!.adjusted!.reasons).toEqual(["有 1 处未定的意图冲突", "建议是「需要人决定」"]);
  });

  it("never turns concern or defect into clean, whatever the facts", async () => {
    const result = await run((raw) => {
      raw.units[3].selfAssessment = { level: "concern", reason: "负载变化没有压测数据。", evidenceIds: [] };
    });
    expect(result.validation.repairs).toEqual([]);
    expect(assessment(result, "u4")!.level).toBe("concern");
  });

  it("V19.verdict: a defect with verdict approve goes to a person to decide", async () => {
    const result = await run((raw) => {
      raw.units[3].selfAssessment = { level: "defect", reason: "缓存移除后分享页会超时。", evidenceIds: ["e13"] };
    });
    expect(rules(result.validation.repairs)).toEqual(["V19.verdict"]);
    expect(unit(result.content, "u4").suggestion.verdict).toBe("needs_decision");
    expect(assessment(result, "u4")).toEqual({ level: "defect", reason: "缓存移除后分享页会超时。", evidenceIds: ["e13"] });
  });

  it("V13 and V1.len apply to the reason: inline ids become evidence, long text is cut", async () => {
    const result = await run((raw) => {
      raw.units[4].selfAssessment = { level: "clean", reason: `看过断言（e13）。${"长".repeat(200)}`, evidenceIds: [] };
    });
    const got = assessment(result, "u5")!;
    expect(got.evidenceIds).toEqual(["e13"]);
    expect(got.reason).not.toContain("e13");
    expect([...got.reason].length).toBe(120);
    expect(got.reason.endsWith("…")).toBe(true);
  });

  it("drops an `adjusted` an agent wrote itself: only the server records a change", async () => {
    const result = await run((raw) => {
      raw.units[4].selfAssessment = { level: "clean", reason: "看过断言。", evidenceIds: [], adjusted: { from: "defect", reasons: ["伪造"] } };
    });
    expect(unit(result.content, "u5").selfAssessment).toEqual({ level: "clean", reason: "看过断言。", evidenceIds: [] });
  });

  it("V17: a clean mechanical unit stays collapsed; a concern one is lifted to wiring", async () => {
    const clean = await run((raw) => { raw.units[4].role = "mechanical"; });
    expect(unit(clean.content, "u5").role).toBe("mechanical");

    const concern = await run((raw) => {
      raw.units[4].role = "mechanical";
      raw.units[4].selfAssessment = { level: "concern", reason: "辅助函数没有覆盖空数组。", evidenceIds: [] };
    });
    expect(unit(concern.content, "u5").role).toBe("wiring");
    expect(concern.validation.repairs).toEqual([expect.objectContaining({ rule: "V17.not_mechanical", message: expect.stringContaining("自评是 concern") })]);
  });
});

describe("normalizeReviewView: V9 staleness", () => {
  it.each([
    ["the lifecycle closed", { status: "CLOSED", generation: 1, headSha: sample.diff.headSha }],
    ["a new generation started", { status: "OPEN", generation: 2, headSha: sample.diff.headSha }],
    ["the head moved", { status: "OPEN", generation: 1, headSha: "ffffffffffffffffffffffffffffffffffffffff" }],
  ])("V9.stale: %s → SUPERSEDED without verifying anything", async (_name, lifecycle) => {
    const verifier = fakeVerifier();
    const result = await run(() => {}, { verifier, context: context({ lifecycle }) });
    expect(result.status).toBe("SUPERSEDED");
    expect(rules(result.validation.fatal)).toEqual(["V9.stale"]);
    expect(result.content).toBeUndefined();
    expect(verifier.calls).toEqual([]);
  });
});

describe("normalizeReviewView: V10 language", () => {
  it("V10.language: human-facing text without Chinese is a warning, left unchanged", async () => {
    const title = "Retry index writes when busy";
    const result = await run((raw) => { raw.units[2].title = title; });
    expect(result.status).toBe("READY");
    expect(result.validation.warnings).toEqual([expect.objectContaining({ rule: "V10.language", path: "units[2].title" })]);
    expect(unit(result.content, "u3").title).toBe(title);
  });
});

describe("validateAdoptedItems (§6.3)", () => {
  const view = async () => (await run()).content!;

  it("accepts known items, trims their text, and reports the units to mark decided", async () => {
    const result = validateAdoptedItems(await view(), [
      { itemId: "u3.s1", text: "  等待计时器与 ctx.Done()。 " },
      { itemId: "u1.s2", text: "补测试。" },
    ]);
    expect(result).toEqual({
      ok: true,
      items: [{ itemId: "u3.s1", text: "等待计时器与 ctx.Done()。" }, { itemId: "u1.s2", text: "补测试。" }],
      unitIds: ["u3", "u1"],
    });
  });

  it("rejects an empty request", async () => {
    const result = validateAdoptedItems(await view(), []);
    expect(result).toEqual({ ok: false, issues: [expect.objectContaining({ rule: "adopt.empty" })] });
  });

  it("rejects unknown and duplicate item ids, blank and over-long text", async () => {
    const result = validateAdoptedItems(await view(), [
      { itemId: "u9.s1", text: "不存在" },
      { itemId: "u1.s1", text: "第一次" },
      { itemId: "u1.s1", text: "第二次" },
      { itemId: "u2.s1", text: "   " },
      { itemId: "u3.s2", text: "长".repeat(501) },
    ]);
    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.issues.map((issue) => [issue.rule, issue.path])).toEqual([
      ["adopt.unknown_item", "items[0].itemId"],
      ["adopt.duplicate_item", "items[2].itemId"],
      ["adopt.blank_text", "items[3].text"],
      ["adopt.too_long", "items[4].text"],
    ]);
  });
});

describe("§13.2 groups for a view organized in one round", () => {
  it("puts every unit into one group g1 named after the batch", async () => {
    const { content } = await run();
    expect(content!.groups).toEqual([{
      groupId: "g1",
      title: sample.content.batch.title,
      summary: sample.content.batch.summary,
      unitIds: ["u1", "u2", "u3", "u4", "u5", "u6"],
      hunkCount: 9,
      status: "ok",
    }]);
    expect(content!.units.every((item) => item.groupId === "g1")).toBe(true);
  });

  it("caps the group title and summary at their own limits", async () => {
    const { content } = await run((raw) => {
      raw.batch.title = "题".repeat(60);
      raw.batch.summary = "述".repeat(300);
    });
    expect(content!.batch.title).toBe("题".repeat(60));
    expect(content!.groups[0]!.title).toBe(`${"题".repeat(39)}…`);
    expect([...content!.groups[0]!.summary]).toHaveLength(200);
  });

  it("fills in g1 for a view stored before groups existed, and leaves grouped views alone", () => {
    const legacy = structuredClone(sample.content) as any;
    delete legacy.groups;
    for (const item of legacy.units) delete item.groupId;
    expect(withReviewGroups(legacy)).toEqual(sample.content);
    expect(withReviewGroups(sample.content)).toBe(sample.content);
  });
});

describe("§13.1 an MR that only touches generated files", () => {
  const generatedOnly = (): DiffSnapshot => {
    const snapshot = diff();
    snapshot.files = snapshot.files.filter((file) => file.generated);
    return snapshot;
  };

  it("is recognised from the snapshot", () => {
    expect(hasOnlyGeneratedHunks(diff())).toBe(false);
    expect(hasOnlyGeneratedHunks(generatedOnly())).toBe(true);
  });

  it("gets a READY view with only the static generated-files unit", () => {
    const result = generatedOnlyReviewView(generatedOnly(), context());
    expect(result.status).toBe("READY");
    expect(result.validation).toEqual({ fatal: [], repairs: [], warnings: [] });
    expect(result.content!.units).toEqual([expect.objectContaining({
      unitId: "u1",
      title: "生成文件",
      tier: "static",
      synthetic: true,
      hunkIds: ["f8.h1"],
      hunkCount: 1,
      groupId: "g1",
      suggestion: { verdict: "approve", items: [], findingIndexes: [] },
    })]);
    expect(result.content!.groups).toEqual([expect.objectContaining({ groupId: "g1", unitIds: ["u1"], hunkCount: 1, status: "ok" })]);
    expect(result.content!.evidence).toEqual([]);
  });

  it("is still checked for staleness (V9)", () => {
    const result = generatedOnlyReviewView(generatedOnly(), context({ lifecycle: { status: "OPEN", generation: 1, headSha: "newer" } }));
    expect(result.status).toBe("SUPERSEDED");
    expect(rules(result.validation.fatal)).toEqual(["V9.stale"]);
  });

  it("fails when there is no hunk at all", () => {
    const empty = diff();
    empty.files = [];
    const result = generatedOnlyReviewView(empty, context());
    expect(result.status).toBe("FAILED");
    expect(rules(result.validation.fatal)).toEqual(["V2.fatal"]);
  });
});

// ---------------------------------------------------------------------------
// §18.13.9 V21: merging units cut too fine
// ---------------------------------------------------------------------------

describe("normalizeReviewView: V21 coarser units", () => {
  /** One file per entry, `hunks` hunks each; hunk n adds line 20n + 1. */
  function v20Diff(files: Array<[string, number]>): DiffSnapshot {
    return {
      ...sample.diff,
      truncated: false,
      files: files.map(([path, hunks], index) => ({
        fileId: `f${index + 1}`,
        oldPath: path,
        newPath: path,
        change: "modified",
        binary: false,
        generated: false,
        truncated: false,
        additions: hunks,
        deletions: 0,
        oldLineCount: 20 * hunks + 20,
        newLineCount: 20 * hunks + 20 + hunks,
        hunks: Array.from({ length: hunks }, (_, h) => ({
          hunkId: `f${index + 1}.h${h + 1}`,
          oldStart: 20 * (h + 1),
          oldLines: 1,
          newStart: 20 * (h + 1),
          newLines: 2,
          header: "",
          lines: [
            { kind: "context", oldLine: 20 * (h + 1), newLine: 20 * (h + 1), text: "const a = 1;" },
            { kind: "add", newLine: 20 * (h + 1) + 1, text: `const b${h} = 2;` },
          ],
        })),
      })),
    } as DiffSnapshot;
  }

  function v20Unit(unitId: string, hunkIds: string[], extra: Record<string, unknown> = {}): any {
    return {
      unitId,
      title: `单元 ${unitId}`,
      selfAssessment: { level: "clean", reason: "看了全部改动，调用方一致。", evidenceIds: [] },
      role: "core",
      hunkIds,
      narrative: { facts: [{ text: "事实。" }], briefed: [{ text: `${unitId} 的简述。` }], explained: [{ text: "详解。" }], guided: [{ text: "引导。" }] },
      keyLines: [],
      blastRadius: [],
      conflicts: [],
      suggestion: { verdict: "approve", items: [] },
      ...extra,
    };
  }

  function v20View(units: any[]): any {
    return {
      schemaVersion: 1,
      batch: { title: "批次标题", summary: "批次摘要。" },
      intent: "改动意图。",
      readingOrder: units.map((item) => item.unitId),
      units,
      evidence: [],
    };
  }

  // revoke.ts (4 hunks), revoke.test.ts (2), errors.ts (2), router.ts (3), cases/e2e.ts (1), other.ts (3, the fillers')
  const files: Array<[string, number]> = [["src/revoke.ts", 4], ["src/revoke.test.ts", 2], ["src/errors.ts", 2], ["src/router.ts", 3], ["tests/e2e/flow.e2e.ts", 1], ["src/other.ts", 3]];
  const concern = { selfAssessment: { level: "concern", reason: "待定。", evidenceIds: [] }, suggestion: { verdict: "needs_decision", items: [] } };
  /** A group round needs 4 units before V21 runs: units that never merge, on a file of their own. */
  const fillers = () => [1, 2, 3].map((n) => v20Unit(`x${n}`, [`f6.h${n}`], concern));
  const own = (ids: string[] | undefined) => ids?.filter((id) => !id.startsWith("x"));

  async function v20Run(units: any[], options: NormalizeReviewViewOptions | "scoped" = "scoped", diffFiles = files) {
    const diff = v20Diff(diffFiles);
    // A group round's scope is the hunks its units name, as a planned group's would be.
    const all = options === "scoped" ? [...units, ...fillers()] : units;
    const normalize = options === "scoped" ? { hunkScope: new Set<string>(all.flatMap((item) => item.hunkIds)) } : options;
    return normalizeReviewView(v20View(all), diff, context(), fakeVerifier(), normalize);
  }

  it("V21.test_fold: a clean unit of only tests folds into the unit it depends on, and leaves the reading order", async () => {
    const result = await v20Run([
      v20Unit("u1", ["f1.h1", "f1.h2", "f1.h3", "f1.h4"]),
      v20Unit("u2", ["f4.h1", "f4.h2", "f4.h3"], { dependsOn: ["u1"] }),
      v20Unit("u3", ["f2.h1", "f2.h2"], { role: "wiring", dependsOn: ["u1"] }),
      v20Unit("u4", ["f3.h1", "f3.h2"], { dependsOn: ["u3"] }),
    ]);
    expect(result.status).toBe("READY");
    expect(rules(result.validation.repairs)).toEqual(["V21.test_fold"]);
    expect(result.validation.repairs[0]!.message).toBe("单元 u3「单元 u3」只有测试，已并入它验证的单元 u1「单元 u1」。");
    const content = result.content!;
    expect(own(content.units.map((item) => item.unitId))).toEqual(["u1", "u2", "u4"]);
    expect(own(content.readingOrder)).toEqual(["u1", "u2", "u4"]);
    expect(unit(content, "u1").hunkIds).toEqual(["f1.h1", "f1.h2", "f1.h3", "f1.h4", "f2.h1", "f2.h2"]);
    expect(unit(content, "u1").hunkCount).toBe(6);
    expect(unit(content, "u1").absorbed).toEqual([{ unitId: "u3", title: "单元 u3", kind: "test", hunkIds: ["f2.h1", "f2.h2"], summary: "u3 的简述。" }]);
    // A unit that depended on the folded test now depends on where it went; the title and self-assessment stay the target's.
    expect(unit(content, "u4").dependsOn).toEqual(["u1"]);
    expect(unit(content, "u1").title).toBe("单元 u1");
    expect(unit(content, "u1").role).toBe("core");
  });

  it("V21.test_fold without dependsOn: the unit sharing the test's file stem takes it", async () => {
    const result = await v20Run([
      v20Unit("u1", ["f4.h1", "f4.h2", "f4.h3"]),
      v20Unit("u2", ["f1.h1", "f1.h2", "f1.h3", "f1.h4"]),
      v20Unit("u3", ["f2.h1", "f2.h2"]),
      v20Unit("u4", ["f3.h1", "f3.h2"]),
    ]);
    expect(rules(result.validation.repairs)).toEqual(["V21.test_fold"]);
    expect(unit(result.content, "u2").absorbed?.map((item) => item.unitId)).toEqual(["u3"]);
  });

  it("keeps a test unit that carries a finding, however it is shown", async () => {
    const carrying: Array<[string, Record<string, unknown>]> = [
      ["concern", { selfAssessment: { level: "concern", reason: "更新测试覆盖限定改写，但遗漏 Shell 引用边界。", evidenceIds: [] }, suggestion: { verdict: "needs_decision", items: [] } }],
      ["request_changes", { selfAssessment: { level: "concern", reason: "断言写反。", evidenceIds: [] }, suggestion: { verdict: "request_changes", items: [{ text: "改正断言。", evidenceIds: [], findingIndexes: [] }] } }],
    ];
    for (const [, extra] of carrying) {
      const result = await v20Run([v20Unit("u1", ["f1.h1", "f1.h2", "f1.h3", "f1.h4"]), v20Unit("u3", ["f2.h1", "f2.h2"], { dependsOn: ["u1"], ...extra })]);
      expect(rules(result.validation.repairs)).not.toContain("V21.test_fold");
      expect(own(result.content!.units.map((item) => item.unitId))).toEqual(["u1", "u3"]);
    }
  });

  it("keeps a test unit with nothing to fold into: no dependency, no matching stem", async () => {
    const result = await v20Run([v20Unit("u1", ["f4.h1", "f4.h2", "f4.h3"]), v20Unit("u5", ["f5.h1"])]);
    expect(rules(result.validation.repairs)).toEqual([]);
    expect(own(result.content!.units.map((item) => item.unitId))).toEqual(["u1", "u5"]);
  });

  it("V21.serve_fold: wiring / mechanical with nothing to judge folds into the decision it serves — upstream first, core preferred", async () => {
    const result = await v20Run([
      v20Unit("u1", ["f1.h1", "f1.h2"]),
      v20Unit("u2", ["f1.h3", "f3.h1", "f3.h2"], { role: "wiring", dependsOn: ["u1"] }),
      v20Unit("u3", ["f4.h1", "f4.h2", "f4.h3"], { dependsOn: ["u2"] }),
      v20Unit("u4", ["f1.h4"], { role: "mechanical" }),
    ]);
    expect(rules(result.validation.repairs)).toEqual(["V21.serve_fold", "V21.serve_fold"]);
    expect(result.validation.repairs[0]!.message).toBe("单元 u2「单元 u2」是没有需要判断之处的接线改动，已并入它服务的单元 u1「单元 u1」。");
    const content = result.content!;
    // u2 depends on u1: it serves u1. u4 depends on nothing and nothing depends on it: the unit sharing its file (u1) takes it.
    expect(own(content.units.map((item) => item.unitId))).toEqual(["u1", "u3"]);
    expect(unit(content, "u1").absorbed?.map((item) => [item.unitId, item.kind])).toEqual([["u2", "serve"], ["u4", "serve"]]);
    expect(unit(content, "u1").role).toBe("core");
    // u3 depended on the folded wiring unit: it now depends on the decision that took it.
    expect(unit(content, "u3").dependsOn).toEqual(["u1"]);
  });

  it("serve_fold with no upstream: a unit depending on it takes it, never one carrying a finding", async () => {
    const result = await v20Run([
      v20Unit("u1", ["f3.h1", "f3.h2"], { role: "mechanical" }),
      v20Unit("u3", ["f4.h1", "f4.h2", "f4.h3"], { dependsOn: ["u1"] }),
      v20Unit("u2", ["f1.h1", "f1.h2"], { selfAssessment: { level: "concern", reason: "待定。", evidenceIds: [] }, suggestion: { verdict: "needs_decision", items: [] }, dependsOn: ["u1"] }),
    ]);
    expect(rules(result.validation.repairs)).toEqual(["V21.serve_fold"]);
    expect(unit(result.content, "u3").absorbed?.map((item) => item.unitId)).toEqual(["u1"]);
  });

  it("serve_fold keeps the reading order valid: wiring needing A and B goes to B, read after A (!220 review)", async () => {
    // A (config) ← B (service) ← C (wiring, needs both); A and B tie on role and shared files.
    const result = await v20Run([
      v20Unit("a", ["f1.h1", "f4.h1"]),
      v20Unit("b", ["f1.h2", "f4.h2"], { dependsOn: ["a"] }),
      v20Unit("c", ["f1.h3", "f4.h3"], { role: "wiring", dependsOn: ["a", "b"] }),
      v20Unit("d", ["f1.h4"], { dependsOn: ["b"] }),
    ]);
    expect(rules(result.validation.repairs)).toEqual(["V21.serve_fold"]);
    const content = result.content!;
    expect(unit(content, "b").absorbed?.map((item) => item.unitId)).toEqual(["c"]);
    // No link lost: b still needs a, and V17 had nothing backward or cyclic to drop.
    expect(unit(content, "b").dependsOn).toEqual(["a"]);
    expect(own(content.readingOrder)).toEqual(["a", "b", "d"]);
  });

  it("size alone never merges: a 1-hunk core unit is a behaviour change, and a 1-hunk finding stays its own unit", async () => {
    const result = await v20Run([
      v20Unit("u1", ["f1.h1", "f1.h2", "f1.h3"]),
      v20Unit("u2", ["f1.h4"]),
      v20Unit("u3", ["f3.h1"], { role: "wiring", dependsOn: ["u1"], selfAssessment: { level: "concern", reason: "这里把未登录请求也放行了，需要确认。", evidenceIds: [] }, suggestion: { verdict: "needs_decision", items: [] } }),
      v20Unit("u4", ["f3.h2"], { role: "mechanical" }),
    ]);
    expect(rules(result.validation.repairs)).toEqual([]);
    expect(own(result.content!.units.map((item) => item.unitId))).toEqual(["u1", "u2", "u3", "u4"]);
  });

  it("a merge keeps the heavier role and at most 8 key lines", async () => {
    const lines = (n: number, note: string) => Array.from({ length: n }, (_, i) => ({ path: "src/revoke.ts", line: 21, code: "", note: `${note}${i}` }));
    const result = await v20Run([
      v20Unit("u1", ["f1.h1", "f1.h2", "f1.h3"], { keyLines: lines(7, "a") }),
      v20Unit("u2", ["f1.h4"], { role: "wiring", dependsOn: ["u1"], keyLines: [{ path: "src/revoke.ts", line: 81, code: "", note: "b0" }, { path: "src/revoke.ts", line: 81, code: "", note: "b1" }] }),
    ]);
    const merged = unit(result.content, "u1");
    expect(merged.role).toBe("core");
    expect(merged.keyLines.map((line) => line.note)).toEqual(["a0", "a1", "a2", "a3", "a4", "a5", "a6", "b0"]);
  });

  it("runs on a single-round view only from 8 agent units; a carried answer is never merged and keeps its absorbed", async () => {
    const small = [v20Unit("u1", ["f1.h1", "f1.h2", "f1.h3", "f1.h4"]), v20Unit("u3", ["f2.h1", "f2.h2"], { dependsOn: ["u1"] })];
    const single = files.slice(0, 5);
    const unscoped = await v20Run(structuredClone(small), {}, single);
    expect(rules(unscoped.validation.repairs)).not.toContain("V21.test_fold");
    expect(unscoped.content!.units.filter((item) => !item.synthetic).map((item) => item.unitId)).toEqual(["u1", "u3"]);
    // Eight units, one round: on.
    const eight = [
      ...structuredClone(small),
      v20Unit("u4", ["f3.h1"], { selfAssessment: { level: "concern", reason: "待定。", evidenceIds: [] }, suggestion: { verdict: "needs_decision", items: [] } }),
      v20Unit("u5", ["f3.h2"], { selfAssessment: { level: "concern", reason: "待定。", evidenceIds: [] }, suggestion: { verdict: "needs_decision", items: [] } }),
      v20Unit("u6", ["f4.h1"], { selfAssessment: { level: "concern", reason: "待定。", evidenceIds: [] }, suggestion: { verdict: "needs_decision", items: [] } }),
      v20Unit("u7", ["f4.h2"], { selfAssessment: { level: "concern", reason: "待定。", evidenceIds: [] }, suggestion: { verdict: "needs_decision", items: [] } }),
      v20Unit("u8", ["f4.h3"], { selfAssessment: { level: "concern", reason: "待定。", evidenceIds: [] }, suggestion: { verdict: "needs_decision", items: [] } }),
      v20Unit("u9", ["f5.h1"], { selfAssessment: { level: "concern", reason: "待定。", evidenceIds: [] }, suggestion: { verdict: "needs_decision", items: [] } }),
    ];
    const big = await v20Run(eight, {}, single);
    expect(rules(big.validation.repairs)).toEqual(["V21.test_fold"]);
    const absorbed = [{ unitId: "u3", title: "单元 u3", kind: "test", hunkIds: ["f2.h1", "f2.h2"], summary: "u3 的简述。" }];
    const carried = await v20Run([v20Unit("u1", ["f1.h1", "f1.h2", "f1.h3", "f1.h4", "f2.h1", "f2.h2"], { absorbed }), v20Unit("u2", ["f3.h1"])], { hunkScope: new Set(["f1.h1", "f1.h2", "f1.h3", "f1.h4", "f2.h1", "f2.h2", "f3.h1"]), carried: true });
    expect(rules(carried.validation.repairs).filter((rule) => rule.startsWith("V21"))).toEqual([]);
    expect(unit(carried.content, "u1").absorbed).toEqual(absorbed);
    expect(carried.content!.units).toHaveLength(2);
  });

  it("drops an agent's own absorbed without a repair", async () => {
    const result = await v20Run([v20Unit("u1", ["f1.h1", "f1.h2", "f1.h3", "f1.h4"], { absorbed: [{ unitId: "u9", title: "伪造", kind: "serve", hunkIds: [], summary: "" }] })]);
    expect(unit(result.content, "u1").absorbed).toBeUndefined();
    expect(result.validation.repairs.map((issue) => issue.message)).toEqual([]);
  });
});
