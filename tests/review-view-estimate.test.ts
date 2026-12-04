import { describe, expect, it } from "vitest";

import {
  defaultReviewViewEstimate,
  estimateFromSamples,
  estimateReviewViewDuration,
  rateQuartiles,
} from "../apps/server/src/modules/review-view/estimate.ts";
import { InMemoryStore } from "../apps/server/src/store.ts";

/** review-view-design §20.6.1: the generation time estimate. */

describe("review view estimate", () => {
  it("uses the fixed table below 20 samples", () => {
    expect(defaultReviewViewEstimate(120)).toEqual({ lowSeconds: 60, highSeconds: 180, basis: "default", samples: 0 });
    expect(defaultReviewViewEstimate(900)).toMatchObject({ lowSeconds: 180, highSeconds: 480 });
    expect(defaultReviewViewEstimate(4_000)).toMatchObject({ lowSeconds: 480, highSeconds: 1_200 });
    expect(estimateFromSamples(Array.from({ length: 19 }, () => ({ seconds: 100, changedLines: 100 })), 100).basis).toBe("default");
  });

  it("scales the history's interquartile seconds per line to this view's size", () => {
    const samples = Array.from({ length: 20 }, (_, index) => ({ seconds: (index + 1) * 10, changedLines: 100 }));
    const { low, high } = rateQuartiles(samples);
    expect(low).toBeCloseTo(0.5);
    expect(high).toBeCloseTo(1.5);
    expect(estimateFromSamples(samples, 400)).toEqual({ lowSeconds: 200, highSeconds: 600, basis: "history", samples: 20 });
    // A tiny view is costed as 50 lines, and never under a minute.
    expect(estimateFromSamples(samples, 3)).toMatchObject({ lowSeconds: 60 });
  });

  it("reads finished views and their tasks' start from the store", async () => {
    const store = new InMemoryStore();
    for (let index = 0; index < 20; index += 1) {
      const task = await store.createTask({
        trigger: "MR_REVIEW_VIEW", project: { id: 1, pathWithNamespace: "g/p" }, mergeRequest: { iid: index + 1, sourceBranch: "f", targetBranch: "main" },
        agent: "codex", payload: {}, headSha: `h${index}`,
      });
      await store.updateTask(task.id, { startedAt: "2026-11-18T00:00:00.000Z" });
      const { view } = await store.createReviewView({
        projectId: 1, mergeRequestIid: index + 1, generation: 1, headSha: `h${index}`, baseSha: "b", startSha: "s", reviewTaskId: "r", status: "GENERATING",
      });
      await store.updateReviewView(view.id, {
        status: "READY", viewTaskId: task.id, readyAt: "2026-11-18T00:05:00.000Z",
        stats: { units: 1, humanUnits: 0, hunks: 1, changedLines: 300, evidence: 0, unverified: 0 },
      });
    }
    // 300 s for 300 lines everywhere: one second per line.
    expect(await estimateReviewViewDuration(store, 600, new Date("2026-11-18T01:00:00.000Z"))).toEqual({
      lowSeconds: 600, highSeconds: 660, basis: "history", samples: 20,
    });
  });
});
