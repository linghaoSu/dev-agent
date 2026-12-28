import { hunkLines, type ReviewViewCommentAnchor } from "@ci-agent/shared";

import { fragmentReader, maxFragments } from "../../review-question-fragment.ts";
import type { ReviewViewAskSelection, ReviewViewFragment } from "../../ports/review-view-question.ts";
import type { ReviewViewRecord } from "../../store.ts";
import { anchorToPosition } from "./anchor.ts";

type SelectedCode = Extract<ReviewViewAskSelection, { fileId: string }>;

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
  if (!file || !input.anchor.hunkId || !file.hunks.some(hunk => hunk.hunkId === input.anchor.hunkId)) {
    return { ok: false, error: "review_view_file_selection_not_found" } as const;
  }
  const { hunkId, side, line, endLine, endSide } = input.anchor;
  const anchor: ReviewViewCommentAnchor = { hunkId, side, line, ...(endLine === undefined ? {} : { endLine, ...(endSide ? { endSide } : {}) }) };
  const mapped = anchorToPosition({ ...diff, files: [file] }, anchor);
  if (!mapped.ok) return { ok: false, error: mapped.error } as const;
  const selection: SelectedCode = {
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

/** Clients identify changed files, never arbitrary paths or repository contents. */
export function reviewViewAskFiles(view: ReviewViewRecord, fileIds: string[], selection: ReviewViewAskSelection,
  hunks: Array<{ fileId: string; hunkId: string }> = []) {
  const { diff } = view;
  if (!diff || diff.headSha !== view.headSha || diff.baseSha !== view.baseSha || diff.startSha !== view.startSha) {
    return { ok: false, error: "review_view_stale" } as const;
  }
  const invalid = { ok: false, error: "review_view_invalid_selection" } as const;
  const fragments = selection.scope === "review" ? 0 : selection.selections?.length ?? 1;
  if (fileIds.length + hunks.length + fragments > maxFragments) return invalid;
  const fileReferences: NonNullable<ReviewViewAskSelection["fileReferences"]> = [];
  const targets = [...fileIds.map(fileId => ({ fileId, hunkId: undefined })), ...hunks];
  for (const { fileId, hunkId } of targets) {
    const file = diff.files.find(candidate => candidate.fileId === fileId);
    if (!file || file.binary) return invalid;
    const oldPath = file.oldPath ?? file.newPath;
    const newPath = file.newPath ?? file.oldPath;
    if (!oldPath || !newPath) return invalid;
    if (hunkId === undefined) {
      fileReferences.push({ fileId, oldPath, newPath });
      continue;
    }
    const hunk = file.hunks.find(item => item.hunkId === hunkId);
    if (!hunk) return invalid;
    const { oldStart, oldLines, newStart, newLines } = hunk;
    fileReferences.push({ fileId, oldPath, newPath, hunk: { hunkId, oldStart, oldLines, newStart, newLines } });
  }
  return { ok: true, fileReferences } as const;
}

interface MultiRequest {
  baseSha: string;
  headSha: string;
  selections: Pick<ReviewViewFragment, "fileId" | "anchor" | "startColumn" | "endColumn">[];
}

export function reviewViewAskSelections(view: ReviewViewRecord, input: MultiRequest) {
  const invalid = { ok: false, error: "review_view_invalid_selection" } as const;
  if ("fileId" in input || "anchor" in input || input.selections.length > maxFragments) return invalid;
  const read = fragmentReader();
  const selections: ReviewViewFragment[] = [];
  let first: SelectedCode | undefined;
  for (const part of input.selections) {
    const { fileId, anchor, startColumn, endColumn } = part;
    const resolved = reviewViewAskSelection(view, { fileId, anchor, baseSha: input.baseSha, headSha: input.headSha });
    if (!resolved.ok) return resolved;
    const file = view.diff!.files.find(candidate => candidate.fileId === fileId)!;
    const hunk = file.hunks.find(candidate => candidate.hunkId === anchor.hunkId)!;
    const clip = read(hunkLines(hunk), part);
    if (!clip) return invalid;
    first ??= resolved.selection;
    selections.push({ fileId, anchor: resolved.selection.anchor, position: resolved.selection.position,
      ...(startColumn === undefined ? {} : { startColumn, endColumn }), contentHash: clip.contentHash });
  }
  if (!first) return invalid;
  return { ok: true, selection: { ...first, selections } } as const;
}

export function reviewOverview(view: ReviewViewRecord, input: { baseSha: string; headSha: string }) {
  if (!view.viewTaskId || view.headSha !== input.headSha || view.baseSha !== input.baseSha) {
    return { ok: false, error: "review_view_stale" } as const;
  }
  const selection: ReviewViewAskSelection = {
    scope: "review", viewId: view.id, viewTaskId: view.viewTaskId, projectId: view.projectId,
    iid: view.mergeRequestIid, generation: view.generation,
    review: { title: view.view?.batch.title ?? "", summary: view.view?.batch.summary ?? "" },
    position: { baseSha: view.baseSha, headSha: view.headSha, startSha: view.startSha },
  };
  return { ok: true, selection } as const;
}
