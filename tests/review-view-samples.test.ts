import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { Evidence, ReviewViewResponse } from "../packages/shared/src/index.ts";

import { normalizeReviewView, type EvidenceCheck, type ReviewViewVerifier } from "../apps/server/src/modules/review-view/normalize.ts";
import { annotateDiffTrivia } from "../apps/server/src/modules/review-view/trivia.ts";

/**
 * These synthetic samples exercise the payload that the server
 * would produce: their trivia marks are the §13.3 rules' output, their
 * content survives normalization unchanged, and their groups (§13.2) cover
 * every unit exactly once.
 */

const SAMPLES = ["sample-review-view.json", "sample-review-view-multi-group.json"] as const;

function load(name: string): ReviewViewResponse {
  return JSON.parse(readFileSync(new URL(`../apps/web/src/views/review/fixtures/${name}`, import.meta.url), "utf8")) as ReviewViewResponse;
}

/** Verifies everything except evidence the sample itself shows as unverified. */
function sampleVerifier(response: ReviewViewResponse): ReviewViewVerifier {
  const unverified = new Map(
    response.content!.evidence.filter((item) => item.verification === "unverified").map((item) => [item.id, item.verificationNote]),
  );
  const check = async (evidence: Evidence): Promise<EvidenceCheck> =>
    unverified.has(evidence.id) ? { verified: false, note: unverified.get(evidence.id)! } : { verified: true };
  return { source: check, doc: check, history: check, ticket: check, graph: check, finding: check };
}

describe.each(SAMPLES)("design sample %s", (name) => {
  it("carries exactly the trivia the §13.3 rules compute", () => {
    const { diff } = load(name);
    const recomputed = structuredClone(diff!);
    annotateDiffTrivia(recomputed.files);
    expect(recomputed).toEqual(diff);
  });

  it("survives normalization: the agent's part comes back unchanged", async () => {
    const response = load(name);
    const content = response.content!;
    const raw = structuredClone(content) as any;
    raw.units = raw.units.filter((unit: any) => !unit.synthetic);
    raw.readingOrder = raw.readingOrder.filter((id: string) => raw.units.some((unit: any) => unit.unitId === id));
    // Enough findings for every index the samples cite; none serious enough to trigger V8.finding.
    const findings = Array.from({ length: 10 }, () => ({ category: "suggestion", severity: "low" }));
    const result = await normalizeReviewView(raw, response.diff!, {
      generation: response.view.generation,
      lifecycle: { status: "OPEN", generation: response.view.generation, headSha: response.diff!.headSha },
      findings,
    }, sampleVerifier(response));

    expect(result.validation.fatal).toEqual([]);
    expect(result.status).toBe("READY");
    expect(result.validation.repairs).toEqual([]);
    const withoutGroup = ({ groupId: _groupId, ...unit }: any) => unit;
    expect(result.content!.units.filter((unit) => !unit.synthetic).map(withoutGroup))
      .toEqual(content.units.filter((unit) => !unit.synthetic).map(withoutGroup));
    expect(result.content!.units.filter((unit) => unit.synthetic).map((unit) => unit.hunkIds))
      .toEqual(content.units.filter((unit) => unit.synthetic).map((unit) => unit.hunkIds));
    expect(result.content!.evidence).toEqual(content.evidence);
  });

  it("puts every unit in exactly one group, with matching hunk counts", () => {
    const { content, diff } = load(name);
    const groups = content!.groups;
    expect(groups.length).toBeGreaterThan(0);
    const listed = groups.flatMap((group) => group.unitIds);
    expect([...listed].sort()).toEqual(content!.units.map((unit) => unit.unitId).sort());
    for (const group of groups) {
      const units = content!.units.filter((unit) => unit.groupId === group.groupId);
      expect(units.map((unit) => unit.unitId)).toEqual(group.unitIds);
      expect(group.hunkCount).toBe(units.reduce((sum, unit) => sum + unit.hunkIds.length, 0));
    }
    const hunks = diff!.files.flatMap((file) => file.hunks.map((hunk) => hunk.hunkId));
    expect(content!.units.flatMap((unit) => unit.hunkIds).sort()).toEqual([...hunks].sort());
  });
});

describe("multi-group sample", () => {
  it("shows whitespace and moves, including a partial move marked per line", () => {
    const { diff } = load("sample-review-view-multi-group.json");
    const hunks = diff!.files.flatMap((file) => file.hunks);
    // Its rewrapped hunk sits in SharePage.tsx: JSX files get no format mark (§13.3「判定原则」).
    expect(new Set(hunks.map((hunk) => hunk.trivia).filter(Boolean))).toEqual(new Set(["whitespace", "moved"]));
    expect(hunks.some((hunk) => !hunk.trivia && hunk.lines!.some((line) => line.moved))).toBe(true);
  });
});
