import { describe, expect, it } from "vitest";

import { trackPreviousFindings } from "../apps/server/src/modules/review-view/finding-track.ts";
import { parseLineMapping } from "../apps/server/src/modules/review-view/incremental.ts";

/**
 * docs/design/review-view-design.md §19.6.1: the previous review's findings
 * judged against the new head, from the line map and this review's findings.
 */

// previous head → this head: a.ts lines 10–11 rewritten into 3 lines, 2 lines inserted at the top of b.ts.
const mapper = parseLineMapping([
  "diff --git a/a.ts b/a.ts",
  "--- a/a.ts",
  "+++ b/a.ts",
  "@@ -10,2 +10,3 @@",
  "diff --git a/b.ts b/b.ts",
  "--- a/b.ts",
  "+++ b/b.ts",
  "@@ -0,0 +1,2 @@",
  "",
].join("\n"));

const finding = (title: string, path: string, line: number) => ({ title, body: `${title}\n详细说明`, category: "issue", severity: "high", location: { path, line } });

describe("§19.6.1 tracking the previous review's findings", () => {
  it("judges each located finding: persists, moved, maybe resolved, not reported again", () => {
    const track = trackPreviousFindings({
      previous: {
        viewId: "v1",
        headSha: "s1",
        findings: [
          finding("改写处的问题", "a.ts", 10),
          finding("仍在原处", "b.ts", 5),
          finding("挪了位置", "b.ts", 20),
          finding("没再报", "b.ts", 30),
          { body: "没有位置的发现" },
        ],
        noteUrls: new Map([[0, "https://gitlab.example/mr/3#note_1"]]),
      },
      current: [finding("仍在原处", "b.ts", 7), finding("挪了位置", "b.ts", 40)],
      mapper,
    });
    expect(track.fromViewId).toBe("v1");
    expect(track.items.map((item) => [item.title, item.fate, item.at])).toEqual([
      ["改写处的问题", "maybe_resolved", { path: "a.ts", line: 10 }],
      ["仍在原处", "persists", { path: "b.ts", line: 7 }],
      ["挪了位置", "moved", { path: "b.ts", line: 40 }],
      ["没再报", "not_reported", { path: "b.ts", line: 32 }],
    ]);
    expect(track.items[0]).toMatchObject({ was: { path: "a.ts", line: 10 }, noteUrl: "https://gitlab.example/mr/3#note_1", severity: "high", excerpt: "改写处的问题\n详细说明" });
  });

  it("matches a finding of a renamed file under its new path (!253 review)", () => {
    const renames = parseLineMapping(["diff --git a/a.ts b/c.ts", "similarity index 100%", "rename from a.ts", "rename to c.ts", ""].join("\n"));
    const track = trackPreviousFindings({
      previous: { viewId: "v1", headSha: "s1", findings: [finding("改名后仍在", "a.ts", 3)] },
      current: [finding("改名后仍在", "c.ts", 3)],
      mapper: renames,
    });
    expect(track.items.map((item) => [item.fate, item.at])).toEqual([["persists", { path: "c.ts", line: 3 }]]);
  });

  it("without a line map, nothing it reported again is placed and the rest may be resolved", () => {
    const track = trackPreviousFindings({
      previous: { viewId: "v1", headSha: "s1", findings: [finding("a", "a.ts", 3), finding("b", "a.ts", 4)] },
      current: [finding("a", "a.ts", 3)],
      mapper: undefined,
    });
    expect(track.items.map((item) => [item.title, item.fate, item.at])).toEqual([
      ["a", "persists", { path: "a.ts", line: 3 }],
      ["b", "maybe_resolved", undefined],
    ]);
  });
});
