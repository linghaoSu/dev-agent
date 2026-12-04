import type { ReviewViewCommentAnchor } from "@ci-agent/shared";

import type { ReviewViewAskSelection } from "../../ports/review-view-question.ts";
import type { ReviewViewRecord } from "../../store.ts";
import { anchorToPosition } from "./anchor.ts";

interface SelectionRequest {
  fileId: string;
  baseSha: string;
  headSha: string;
  anchor: ReviewViewCommentAnchor;
}

/** Resolves a selection against the current view's own published diff. */
export function reviewViewAskSelection(view: ReviewViewRecord, input: SelectionRequest) {
  const { diff } = view;
  if (view.status !== "READY" || !view.viewTaskId || !diff ||
      input.headSha !== view.headSha || input.baseSha !== view.baseSha ||
      diff.headSha !== view.headSha || diff.baseSha !== view.baseSha || diff.startSha !== view.startSha) {
    return { ok: false, error: "review_view_stale" } as const;
  }
  const file = diff.files.find(candidate => candidate.fileId === input.fileId);
  if (!file || !file.hunks.some(hunk => hunk.hunkId === input.anchor.hunkId)) {
    return { ok: false, error: "review_view_file_selection_not_found" } as const;
  }
  const { hunkId, side, line, endLine, endSide } = input.anchor;
  const anchor: ReviewViewCommentAnchor = { hunkId, side, line, ...(endLine === undefined ? {} : { endLine, ...(endSide ? { endSide } : {}) }) };
  const mapped = anchorToPosition({ ...diff, files: [file] }, anchor);
  if (!mapped.ok) return { ok: false, error: mapped.error } as const;
  const selection: ReviewViewAskSelection = {
    viewId: view.id,
    viewTaskId: view.viewTaskId,
    projectId: view.projectId,
    iid: view.mergeRequestIid,
    generation: view.generation,
    fileId: file.fileId,
    anchor,
    position: mapped.position,
  };
  return { ok: true, selection } as const;
}

export type { ReviewViewAskSelection } from "../../ports/review-view-question.ts";
