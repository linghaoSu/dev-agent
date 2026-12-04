import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { ReviewViewResponse } from "../packages/shared/src/index.ts";

import { formatReport, replay, type ExportedHead, type ReplayOptions } from "../scripts/review-view-replay.ts";

/**
 * review-view-design §16.5: the offline replay's simulation on a two-head
 * history built from the multi-group sample. The second head only inserts
 * two lines at the top of CatalogPage.tsx, so it carries g1 whole and reruns
 * g2's new hunk.
 */

const sample = JSON.parse(readFileSync(
  new URL("../apps/web/src/views/review/fixtures/sample-review-view-multi-group.json", import.meta.url),
  "utf8",
)) as ReviewViewResponse;

function heads(secondPushAfterReviewSeconds: number): ExportedHead[] {
  const second = structuredClone(sample.diff!);
  second.headSha = "f".repeat(40);
  const page = second.files.find((file) => file.newPath === "src/ui/catalog/CatalogPage.tsx")!;
  for (const hunk of page.hunks) {
    hunk.newStart += 2;
    for (const line of hunk.lines ?? []) if (line.newLine !== undefined) line.newLine += 2;
  }
  page.hunks.unshift({
    hunkId: "x", oldStart: 0, oldLines: 0, newStart: 1, newLines: 2, header: "",
    lines: [{ kind: "add", newLine: 1, text: "import a;" }, { kind: "add", newLine: 2, text: "import b;" }],
  });
  page.hunks.forEach((hunk, index) => { hunk.hunkId = `${page.fileId}.h${index + 1}`; });
  const at = (seconds: number) => new Date(Date.UTC(2026, 10, 6, 1, 0, 0) + seconds * 1000).toISOString();
  const firstReviewDone = 60;
  return [
    {
      headSha: sample.diff!.headSha,
      review: { createdAt: at(0), completedAt: at(firstReviewDone) },
      viewRun: { startedAt: at(firstReviewDone + 2), completedAt: at(firstReviewDone + 302), tokens: 900_000 },
      diff: structuredClone(sample.diff!),
      view: structuredClone(sample.content!),
    },
    {
      headSha: second.headSha,
      review: { createdAt: at(firstReviewDone + secondPushAfterReviewSeconds), completedAt: at(firstReviewDone + secondPushAfterReviewSeconds + 60) },
      viewRun: { startedAt: at(firstReviewDone + secondPushAfterReviewSeconds + 62), completedAt: at(firstReviewDone + secondPushAfterReviewSeconds + 362), tokens: 900_000 },
      diff: second,
      view: null,
    },
  ];
}

const options: ReplayOptions = {
  debounceSeconds: 180,
  maxChangedRatio: 0.5,
  budget: { maxChangedLines: 1500, maxFiles: 40 },
  lineMapper: async () => ({
    mapLine: (path, line) => ({ path, line: path === "src/ui/catalog/CatalogPage.tsx" ? line + 2 : line }),
    mapPath: (path) => path,
  }),
};

describe("review view replay (§16.5)", () => {
  it("plans the later head incrementally against the last READY view", async () => {
    const report = await replay({ mergeRequest: "demo!1", heads: heads(3600) }, options);
    expect(report.plans[1]).toMatchObject({
      decision: "incremental",
      baseline: sample.diff!.headSha,
      changedSincePrevious: 1,
      fullGroups: 2,
      carriedGroups: 1,
      rerunGroups: 1,
      carriedUnits: 4,
      rerunUnits: 0,
      rerunHunks: 1,
      fullRounds: 3,
      incrementalRounds: 1,
    });
    // Pushes an hour apart: nothing is skipped or stopped. The second head never reached READY, so its
    // full cost is the READY average per hunk (900k / 8) times its 9 hunks; incremental, a third of the rounds.
    expect(report.scenarios.current.tokens).toBe(900_000 + 1_012_500);
    expect(report.scenarios.incremental.tokens).toBe(900_000 + 337_500);
    expect(report.scenarios.both.heads.map((head) => head.outcome)).toEqual(["ready", "ready"]);
  });

  it("skips a view whose next push lands inside the debounce, and cuts one short that it lands inside", async () => {
    // Second push 60 s after the first review: inside the 180 s debounce.
    const skipped = await replay({ mergeRequest: "demo!1", heads: heads(60) }, options);
    expect(skipped.scenarios.debounce.heads[0]).toEqual({ outcome: "skipped", tokens: 0 });
    // Without the debounce the first view starts at once and is cut short after 58 of its 300 s.
    expect(skipped.scenarios.current.heads[0]).toEqual({ outcome: "stopped", tokens: Math.round(900_000 * 58 / 300) });

    const report = formatReport(skipped, options);
    const baselineHead = sample.diff!.headSha.slice(0, 8);
    expect(report).toContain(`| 1 | ${baselineHead} | 防抖跳过 | 0.00M |`);
    expect(report).toContain(`| 2 | ffffffff | 9 | 1 | ${baselineHead} | 增量 | 2/4/3 | 1 | 1 | 4 | 0 | 1 | 1 |`);
  });
});
