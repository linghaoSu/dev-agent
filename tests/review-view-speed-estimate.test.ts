import { describe, expect, it } from "vitest";

import {
  MR74_GROUP_HUNKS,
  estimateBatchedTimeline,
  formatEstimate,
  groupSecondsByHunks,
  sequentialAllAtOnce,
} from "../scripts/review-view-speed-estimate.ts";

/** review-view-design §17.4: the lane model behind the !74 estimate. */
describe("review view speed estimate (§17.4)", () => {
  const common = { debounceSeconds: 180, planSeconds: 90 };

  it("hands groups to the first free lane in plan order", () => {
    const estimate = estimateBatchedTimeline({ ...common, groupSeconds: [100, 50, 50, 50], concurrency: 2 });
    // Lanes start at 270 s: g1 270→370, g2 270→320, g3 320→370, g4 370→420.
    expect(estimate.groupDone).toEqual([370, 320, 370, 420]);
    expect(estimate.firstGroupVisible).toBe(320);
    expect(estimate.complete).toBe(420);
  });

  it("is the old sequential run with concurrency 1, except that groups show up one by one", () => {
    const groupSeconds = [120, 150, 180];
    const sequential = estimateBatchedTimeline({ ...common, groupSeconds, concurrency: 1 });
    expect(sequential.groupDone).toEqual([390, 540, 720]);
    expect(sequentialAllAtOnce({ ...common, groupSeconds })).toMatchObject({ firstGroupVisible: 720, complete: 720 });
  });

  it("scales !74's ten groups between two and three minutes by hunk count", () => {
    const seconds = groupSecondsByHunks(MR74_GROUP_HUNKS);
    expect(seconds).toHaveLength(10);
    expect(Math.min(...seconds)).toBe(120);
    expect(Math.max(...seconds)).toBe(180);
  });

  it("estimates !74: about 29 minutes before, about 14 with concurrency 3, first group after about 7", () => {
    const groupSeconds = groupSecondsByHunks(MR74_GROUP_HUNKS);
    const before = sequentialAllAtOnce({ ...common, planSeconds: 92, groupSeconds });
    const after = estimateBatchedTimeline({ ...common, planSeconds: 92, groupSeconds, concurrency: 3 });
    expect(before.complete / 60).toBeCloseTo(29.2, 1);
    expect(after.complete / 60).toBeCloseTo(14.2, 1);
    expect(after.firstGroupVisible / 60).toBeCloseTo(6.6, 1);
    expect(formatEstimate({ debounceSeconds: 180, planSeconds: 92, slower: 0.2 })).toContain("| 逐组发布 + 并发 3（单组慢 20%） | 7.0 分钟 | 16.1 分钟 |");
  });
});
