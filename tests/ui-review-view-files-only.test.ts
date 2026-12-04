import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { ReviewViewResponse } from "../packages/shared/src/index.ts";

import { devReviewView } from "../apps/web/src/views/review/dev-fixture.ts";
import {
  FILES_ONLY_PROGRESS_SEARCH,
  filesOnlyContent,
  filesOnlyNotice,
  filesOnlyPinSearch,
  filesOnlyRoute,
  filesOnlyState,
  isProgressRoute,
} from "../apps/web/src/views/review/files-only.ts";
import { staleBanner } from "../apps/web/src/views/review/model.ts";
import { resolveRoute } from "../apps/web/src/views/review/navigation.ts";

/**
 * docs/design/review-view-design.md §19.2 on the console side: a view whose
 * diff is out but whose units are not (still organizing, or failed) opens
 * as a file view; the「单元」tab leads to the generating / failed page.
 */

function sample(): ReviewViewResponse {
  return JSON.parse(
    readFileSync(new URL("../apps/web/src/views/review/fixtures/sample-review-view-multi-group.json", import.meta.url), "utf8"),
  ) as ReviewViewResponse;
}

function withoutUnits(status: ReviewViewResponse["view"]["status"]): ReviewViewResponse {
  const { content: _content, ...rest } = sample();
  return { ...rest, view: { ...rest.view, status, readyAt: null, stats: null } };
}

describe("§19.2 files-only state", () => {
  it("is files-only while GENERATING or FAILED with a diff and no organized unit", () => {
    expect(filesOnlyState(withoutUnits("GENERATING"))).toBe("generating");
    expect(filesOnlyState(withoutUnits("FAILED"))).toBe("failed");
    // Placeholders of pending groups (§17.1) are not units.
    const placeholders = sample();
    placeholders.view.status = "GENERATING";
    placeholders.content!.units = placeholders.content!.units.map((unit) => ({ ...unit, placeholder: true, synthetic: true }));
    expect(filesOnlyState(placeholders)).toBe("generating");
  });

  it("is not files-only with units, without a diff, or in other states", () => {
    const ready = sample();
    expect(filesOnlyState(ready)).toBeNull();
    const partial = sample();
    partial.view.status = "GENERATING";
    expect(filesOnlyState(partial)).toBeNull();
    const { diff: _diff, ...noDiff } = withoutUnits("GENERATING");
    expect(filesOnlyState(noDiff as ReviewViewResponse)).toBeNull();
    for (const status of ["READY", "SUPERSEDED", "CLOSED", "SKIPPED"] as const) {
      expect([status, filesOnlyState(withoutUnits(status))]).toEqual([status, null]);
    }
  });

  it("renders with empty content titled by the MR", () => {
    const response = withoutUnits("GENERATING");
    const content = filesOnlyContent(response);
    expect(content.units).toEqual([]);
    expect(content.groups).toEqual([]);
    expect(content.evidence).toEqual([]);
    expect(content.batch.title).toBe(response.mergeRequest.title);
    expect(filesOnlyContent({ ...response, mergeRequest: { ...response.mergeRequest, title: "" } }).batch.title).toBe(`MR !${response.view.mergeRequestIid}`);
  });

  it("keeps every route on the file view except the progress page", () => {
    const route = (search: string) => {
      const params = new URLSearchParams(search);
      return filesOnlyRoute(resolveRoute(params), true, params);
    };
    expect(route("")).toEqual({ view: "files", fileId: null, hunkId: null });
    expect(route("?unit=g1.u1")).toEqual({ view: "files", fileId: null, hunkId: null });
    expect(route("?view=files&file=f3&hunk=f3.h1")).toEqual({ view: "files", fileId: "f3", hunkId: "f3.h1" });
    expect(isProgressRoute(new URLSearchParams(FILES_ONLY_PROGRESS_SEARCH))).toBe(true);
    expect(isProgressRoute(new URLSearchParams("?view=files"))).toBe(false);
    // With units, the route is left alone.
    const params = new URLSearchParams("?unit=g1.u1");
    expect(filesOnlyRoute(resolveRoute(params), false, params)).toEqual({ view: "units", unitId: "g1.u1" });
  });

  it("pins the file view in the URL, so the units arriving later keep the reader on it (!248 review)", () => {
    const pin = (search: string, filesOnly = true) => filesOnlyPinSearch(new URLSearchParams(search), filesOnly);
    expect(pin("")).toBe("?view=files");
    expect(pin("?unit=g1.u1&depth=deep")).toBe("?depth=deep&view=files");
    expect(pin("?group=g2")).toBe("?view=files");
    expect(pin("?view=files&file=f3")).toBeNull();
    expect(pin(FILES_ONLY_PROGRESS_SEARCH)).toBeNull();
    expect(pin("", false)).toBeNull();
    // Once pinned, the same URL resolves to the file view with units too.
    const params = new URLSearchParams(pin("")!);
    expect(filesOnlyRoute(resolveRoute(params), false, params)).toEqual({ view: "files", fileId: null, hunkId: null });
  });

  it("says where the units are", () => {
    const planning = withoutUnits("GENERATING");
    planning.view.progress = { phase: "plan", groupsDone: 0, groupsTotal: 0 };
    expect(filesOnlyNotice(planning, "generating")).toBe("单元还在整理中（正在规划分组），文件视图已可用");
    const grouping = withoutUnits("GENERATING");
    grouping.view.progress = { phase: "units", groupsDone: 1, groupsTotal: 4 };
    expect(filesOnlyNotice(grouping, "generating")).toBe("单元还在整理中（已完成 1/4 组），文件视图已可用");
    expect(filesOnlyNotice(withoutUnits("GENERATING"), "generating")).toBe("单元还在整理中（整理中），文件视图已可用");
    expect(filesOnlyNotice(withoutUnits("FAILED"), "failed")).toBe("单元整理失败，文件视图仍可用");
  });
});

describe("§19.2 the newer view's file view", () => {
  it("links to the newer view's files once its diff is out", () => {
    const response = sample();
    response.newer = { id: "next", status: "GENERATING", files: true };
    expect(staleBanner(response)).toEqual({ kind: "files", id: "next" });
    response.newer = { id: "next", status: "GENERATING" };
    expect(staleBanner(response)).toEqual({ kind: "generating" });
    response.newer = { id: "next", status: "READY", files: true };
    expect(staleBanner(response)).toEqual({ kind: "ready", id: "next" });
  });
});

describe("§19.2 dev samples", () => {
  it("serves a files-only view while planning and after a failure", async () => {
    const generating = await devReviewView("sample-files-only");
    expect(filesOnlyState(generating as ReviewViewResponse)).toBe("generating");
    const failed = await devReviewView("sample-files-only-failed");
    expect(filesOnlyState(failed as ReviewViewResponse)).toBe("failed");
    const older = await devReviewView("sample-newer-files");
    expect(staleBanner(older as ReviewViewResponse)).toEqual({ kind: "files", id: "sample-files-only" });
  });
});
