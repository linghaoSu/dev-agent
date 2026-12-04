import type { NormalizedReviewView, ReviewViewResponse } from "@ci-agent/shared";

import type { ReviewRoute } from "./navigation.ts";
import { realUnits } from "./partial.ts";

/**
 * §19.2 the file view before the units: the view task publishes the diff
 * before any agent round, so a GENERATING view (and a FAILED one whose units
 * never came) already has a file view. `generating` / `failed` say which;
 * null when the view has units, or no diff, or is in another state.
 */
export type FilesOnlyState = "generating" | "failed";

export function filesOnlyState(response: ReviewViewResponse): FilesOnlyState | null {
  if (!response.diff) return null;
  if (realUnits(response.content?.units ?? []).length > 0) return null;
  if (response.view.status === "GENERATING") return "generating";
  if (response.view.status === "FAILED") return "failed";
  return null;
}

/** The content a files-only view renders with: no units, groups or evidence; the MR title stands in for the batch title. */
export function filesOnlyContent(response: ReviewViewResponse): NormalizedReviewView {
  return {
    schemaVersion: 1,
    batch: { title: response.mergeRequest.title || `MR !${response.view.mergeRequestIid}`, summary: "" },
    groups: [],
    units: [],
    evidence: [],
  };
}

/** The search of the files-only page's「单元」tab: the generating / failed page, inside the workspace. */
export const FILES_ONLY_PROGRESS_SEARCH = "?view=progress";

export function isProgressRoute(params: URLSearchParams): boolean {
  return params.get("view") === "progress";
}

/** §19.2 the strip on top of a files-only view. */
export function filesOnlyNotice(response: ReviewViewResponse, state: FilesOnlyState): string {
  if (state === "failed") return "单元整理失败，文件视图仍可用";
  const progress = response.view.progress;
  const step = !progress
    ? "整理中"
    : progress.phase === "plan"
      ? "正在规划分组"
      : `已完成 ${progress.groupsDone}/${progress.groupsTotal} 组`;
  return `单元还在整理中（${step}），文件视图已可用`;
}

/** Files-only: the file view on every route except the progress page; otherwise the route as resolved. */
export function filesOnlyRoute(route: ReviewRoute, filesOnly: boolean, params: URLSearchParams): ReviewRoute {
  if (!filesOnly || route.view === "files") return route;
  return { view: "files", fileId: params.get("file"), hunkId: params.get("hunk") };
}

/**
 * Files-only, on a URL that is not the file view nor the progress page: the
 * search that pins the file view (the URL is replaced with it), so units
 * arriving later do not turn the same URL into the overview. Null otherwise.
 */
export function filesOnlyPinSearch(params: URLSearchParams, filesOnly: boolean): string | null {
  if (!filesOnly) return null;
  const view = params.get("view");
  if (view === "files" || view === "progress") return null;
  const next = new URLSearchParams(params);
  next.delete("unit");
  next.delete("group");
  next.set("view", "files");
  return `?${next.toString()}`;
}
