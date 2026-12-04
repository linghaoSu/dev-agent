import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  extractReviewCommentsFromMessageWithDiagnostics,
  extractReviewCommentsFromMessageWithFunnel,
} from "../apps/server/src/reporter.ts";

const currentDir = dirname(fileURLToPath(import.meta.url));
const fixturesDir = join(currentDir, "fixtures", "review-baseline");

function fixtureCases(): string[] {
  return readdirSync(fixturesDir)
    .filter((file) => file.endsWith(".message.txt"))
    .map((file) => file.replace(/\.message\.txt$/, ""))
    .sort();
}

describe("review extraction baseline", () => {
  const cases = fixtureCases();

  it("has at least the expected number of representative fixtures", () => {
    // Raised from 5 to 25 by issue #58 (T1.2): the schema-validation and
    // parse-failure hardening is justified by a differential baseline, so the
    // baseline itself must stay large enough to be evidence.
    expect(cases.length).toBeGreaterThanOrEqual(25);
  });

  for (const caseName of cases) {
    it(`replays extraction behavior for fixture: ${caseName}`, () => {
      const message = readFileSync(join(fixturesDir, `${caseName}.message.txt`), "utf8");
      const expected = JSON.parse(readFileSync(join(fixturesDir, `${caseName}.expected.json`), "utf8"));

      const actual = extractReviewCommentsFromMessageWithFunnel(message);

      expect(actual).toEqual(expected);
    });
  }

  // The zero-diff claim that justifies issue #58's hardening: adding schema
  // validation and parse-failure recording changed the *observability* surface
  // only. `extractReviewCommentsFromMessageWithDiagnostics` -- the entry point
  // that runs validation -- must produce byte-identical comments and funnel to
  // the pre-hardening snapshots for every fixture, including the malformed and
  // shape-mismatched ones. If validation ever gated extraction, these fail.
  for (const caseName of cases) {
    it(`validation-aware extraction is diff-free for fixture: ${caseName}`, () => {
      const message = readFileSync(join(fixturesDir, `${caseName}.message.txt`), "utf8");
      const expected = JSON.parse(readFileSync(join(fixturesDir, `${caseName}.expected.json`), "utf8"));

      const { comments, funnel } = extractReviewCommentsFromMessageWithDiagnostics(message);

      expect({ comments, funnel }).toEqual(expected);
    });
  }

  it("flags a parsing funnel gap for the bad-json fixture (candidateBlocks > parsedBlocks)", () => {
    const message = readFileSync(join(fixturesDir, "04-bad-json.message.txt"), "utf8");
    const { funnel } = extractReviewCommentsFromMessageWithFunnel(message);

    expect(funnel.candidateBlocks - funnel.parsedBlocks).toBeGreaterThan(0);
  });

  it("does not flag a funnel gap when every candidate block parses cleanly", () => {
    const message = readFileSync(join(fixturesDir, "01-pure-json.message.txt"), "utf8");
    const { funnel } = extractReviewCommentsFromMessageWithFunnel(message);

    expect(funnel.candidateBlocks - funnel.parsedBlocks).toBe(0);
  });
});
