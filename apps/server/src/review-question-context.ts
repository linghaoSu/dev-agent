import { GitLabResponseTooLargeError, type GitLabClient, type GitLabFileDiff, type GitLabMergeRequestDetails, type GitLabMergeRequestDiffVersion } from "@ci-agent/gitlab";
import type { Task } from "@ci-agent/shared";

import type { ReviewViewAskSelection } from "./ports/review-view-question.ts";
import { fragmentReader, maxFragments, maxSelectionBytes, maxSelectionLines } from "./review-question-fragment.ts";
import { parseUnifiedDiff } from "./gitlab-unified-diff.ts";

export type GitLabAskReader = Pick<GitLabClient, "getMergeRequest" | "listMergeRequestDiffVersions" | "getMergeRequestDiffVersion">;
const maxFileBytes = 64 * 1024;
const maxContextBytes = 256 * 1024;
const selectedContextLines = 3;
const isSha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const isId = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export async function loadReviewQuestionContext(input: {
  task: Task;
  gitlab: GitLabAskReader;
  stillCurrent: () => Promise<boolean>;
  selection?: ReviewViewAskSelection;
  selectionOnly?: boolean;
  signal?: AbortSignal;
}): Promise<string> {
  const { task, gitlab } = input;
  const deadline = AbortSignal.timeout(30_000);
  const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
  const projectId = task.project.id;
  const iid = task.mergeRequest?.iid;
  const headSha = task.headSha;
  if (task.trigger !== "SESSION_ASK" || task.agent !== "codex" || !isId(projectId) || !isId(iid) ||
      !isSha(headSha) || !isId(task.generation)) {
    throw new Error("AX /ask requires a pinned merge request and generation");
  }
  const assertCurrent = async () => {
    signal.throwIfAborted();
    if (!await input.stillCurrent()) throw new Error("AX /ask merge request generation or task claim changed");
    signal.throwIfAborted();
  };
  await assertCurrent();
  const mr = await gitlab.getMergeRequest(projectId, iid, signal);
  const mergeRequestId = mr.id;
  const refs = mr.diff_refs;
  if (!isId(mergeRequestId) || !sameOpenMr(mr) || !isSha(refs?.base_sha) || !isSha(refs?.start_sha)) {
    throw new Error("AX /ask merge request diff refs do not match the pinned head");
  }
  const selection = input.selection;
  if (selection && (selection.projectId !== projectId || selection.iid !== iid || selection.generation !== task.generation ||
      selection.position.headSha !== headSha || selection.position.baseSha !== refs.base_sha ||
      selection.position.startSha !== refs.start_sha)) {
    throw new Error("AX /ask selection does not match the pinned merge request version");
  }
  const matches = (version: GitLabMergeRequestDiffVersion) => version.merge_request_id === mergeRequestId &&
    version.head_commit_sha === headSha && version.base_commit_sha === refs.base_sha && version.start_commit_sha === refs.start_sha;
  const listed = await gitlab.listMergeRequestDiffVersions(projectId, iid, signal);
  const version = Array.isArray(listed) && listed.find(item => isId(item?.id) && matches(item));
  if (!version) throw new Error("AX /ask has no diff version for the pinned merge request");
  const response = await gitlab.getMergeRequestDiffVersion(projectId, iid, version.id, signal).then(
    detail => ({ detail, omittedAll: false } as const),
    (error: unknown) => {
      if (!(error instanceof GitLabResponseTooLargeError) || !["collected", "overflow"].includes(version.state)) throw error;
      return { omittedAll: true } as const;
    },
  );
  if (!response.omittedAll && (!response.detail || response.detail.id !== version.id || !matches(response.detail) ||
      !["collected", "overflow"].includes(response.detail.state) || !Array.isArray(response.detail.diffs))) {
    throw new Error("AX /ask diff response does not match the pinned merge request version");
  }
  const current = await gitlab.getMergeRequest(projectId, iid, signal);
  if (!sameOpenMr(current) || current.id !== mergeRequestId || current.diff_refs?.base_sha !== refs.base_sha ||
      current.diff_refs?.start_sha !== refs.start_sha) {
    throw new Error("AX /ask merge request changed while preparing its diff");
  }
  await assertCurrent();

  const binding = { projectId, iid, generation: task.generation, versionId: version.id, headSha,
    baseSha: refs.base_sha, startSha: refs.start_sha };
  let fileEvidence: { files: Array<{ oldPath: string; newPath: string; diff: string }>; incomplete: boolean } | undefined;
  if (selection?.fileReferences) {
    const unavailable = new Error("The selected files are unavailable in the pinned GitLab diff");
    const references = selection.fileReferences;
    const fragments = selection.scope === "review" ? 0 : selection.selections?.length ?? 1;
    if (!input.selectionOnly || response.omittedAll || !references.length || references.length + fragments > maxFragments) throw unavailable;
    // Reserve room for each requested file. Never replace an omitted reference with a general review.
    const budget = Math.floor(40 * 1024 / references.length);
    let incomplete = false;
    const files = references.map(({ oldPath, newPath }) => {
      const file = selectedFile({ oldPath, newPath }, response.detail.diffs!);
      if (!file) throw unavailable;
      const excerpt = { oldPath, newPath, diff: file.diff!.slice(0, 4096) };
      while (Buffer.byteLength(JSON.stringify(excerpt)) + 1 > budget) {
        if (!excerpt.diff) throw unavailable;
        excerpt.diff = excerpt.diff.slice(0, Math.floor(excerpt.diff.length / 2));
      }
      if (excerpt.diff !== file.diff) incomplete = true;
      return excerpt;
    });
    fileEvidence = { files, incomplete };
  }
  if (selection?.scope === "review") {
    if (!input.selectionOnly) throw new Error("Review overview requires a private question");
    if (fileEvidence) return JSON.stringify({ mergeRequest: binding, ...fileEvidence }) + "\n";
    const files: GitLabFileDiff[] = response.omittedAll ? [] : response.detail.diffs!;
    const excerpts = [];
    let remaining = 40 * 1024;
    let incomplete = response.omittedAll || response.detail.state === "overflow";
    for (const file of files) {
      if (!file || !file.old_path || !file.new_path || file.collapsed || file.too_large || typeof file.diff !== "string") {
        incomplete = true;
        continue;
      }
      const excerpt = { oldPath: file.old_path, newPath: file.new_path, diff: file.diff.slice(0, 4096) };
      const size = Buffer.byteLength(JSON.stringify(excerpt)) + 1;
      if (size > remaining) {
        incomplete = true;
        continue;
      }
      remaining -= size;
      if (excerpt.diff !== file.diff) incomplete = true;
      excerpts.push(excerpt);
    }
    return JSON.stringify({ mergeRequest: binding, review: selection.review, incomplete, files: excerpts }) + "\n";
  }
  if (selection?.selections) {
    const unavailable = new Error("The selected fragments are unavailable in the pinned GitLab diff");
    if (!input.selectionOnly || response.omittedAll || !selection.selections.length ||
        selection.selections.length > maxFragments) throw unavailable;
    const read = fragmentReader();
    const selections = selection.selections.map(part => {
      const { position, anchor, startColumn, endColumn } = part;
      if (position.baseSha !== binding.baseSha || position.startSha !== binding.startSha ||
          position.headSha !== binding.headSha) throw unavailable;
      const file = selectedFile(position, response.detail.diffs!);
      if (!file) throw unavailable;
      for (const hunk of parseUnifiedDiff(file.diff!)) {
        const clip = read(hunk.lines, part);
        if (!clip) continue;
        if (clip.contentHash !== part.contentHash) throw unavailable;
        return { anchor, position, startColumn, endColumn, text: clip.text };
      }
      throw unavailable;
    });
    return JSON.stringify({ mergeRequest: binding, ...fileEvidence, selections }) + "\n";
  }
  const selected = selection ? evidenceForSelection(selection, response.omittedAll ? [] : response.detail.diffs!, input.selectionOnly) : undefined;
  if (input.selectionOnly) {
    if (selected?.status !== "available") throw new Error("The selected lines are unavailable in the pinned GitLab diff");
    return JSON.stringify({ mergeRequest: binding, ...fileEvidence, selection: selected }) + "\n";
  }
  const selectionField = selected ? { selection: selected } : {};
  if (response.omittedAll) {
    return JSON.stringify({
      mergeRequest: { ...binding, ...selectionField, incomplete: true, omittedFiles: null, omittedReason: "gitlab_response_too_large" },
      files: [],
    }) + "\n";
  }

  const files: string[] = [];
  let bytes = selected ? Buffer.byteLength(JSON.stringify(selected)) : 0;
  let omittedFiles = 0;
  for (const file of response.detail.diffs!) {
    if (!file || file.collapsed || file.too_large || typeof file.diff !== "string" ||
        typeof file.old_path !== "string" || !file.old_path || typeof file.new_path !== "string" || !file.new_path) {
      omittedFiles++;
      continue;
    }
    const metadata = {
      ...(file.renamed_file === true && file.old_path !== file.new_path ? { renamedFile: true } : {}),
      ...(file.new_file === true ? { newFile: true } : {}),
      ...(file.deleted_file === true ? { deletedFile: true } : {}),
    };
    if (!file.diff && (file.collapsed !== false || file.too_large !== false || Object.keys(metadata).length !== 1)) {
      omittedFiles++;
      continue;
    }
    const entry = JSON.stringify({ oldPath: file.old_path, newPath: file.new_path, diff: file.diff, ...metadata });
    const size = Buffer.byteLength(entry) + 1;
    if (size > maxFileBytes || bytes + size > maxContextBytes) {
      omittedFiles++;
      continue;
    }
    files.push(entry);
    bytes += size;
  }
  const header = JSON.stringify({ ...binding, ...selectionField, incomplete: response.detail.state === "overflow" || omittedFiles > 0, omittedFiles });
  return `{"mergeRequest":${header},"files":[${files.join(",")}]}\n`;

  function sameOpenMr(value: GitLabMergeRequestDetails) {
    return (value.target_project_id ?? value.project_id) === projectId && value.iid === iid &&
      value.state === "opened" && value.sha === headSha && value.diff_refs?.head_sha === headSha;
  }
}

type SelectedCode = Extract<ReviewViewAskSelection, { fileId: string }>;

function selectedFile(position: Pick<SelectedCode["position"], "oldPath" | "newPath">, files: GitLabFileDiff[]) {
  const matches = files.filter(file => file?.old_path === position.oldPath && file.new_path === position.newPath);
  const file = matches[0];
  if (matches.length === 1 && file && !file.collapsed && !file.too_large && typeof file.diff === "string") return file;
}

function evidenceForSelection(selection: SelectedCode, files: GitLabFileDiff[], sideOnly = false) {
  const { position, anchor } = selection;
  const { hunkId, side, line, endSide, endLine } = anchor;
  const bounds = {
    hunkId, side, line,
    ...(endLine === undefined ? {} : { endLine, ...(endSide ? { endSide } : {}) }),
  };
  const locator = { anchor: bounds, position };
  const missing = { ...locator, status: "unavailable" as const, reason: "selected_lines_not_in_gitlab_diff" };
  const file = selectedFile(position, files);
  if (!file) return missing;
  for (const hunk of parseUnifiedDiff(file.diff!)) {
    const rows = sideOnly && (endSide ?? side) === side
      ? hunk.lines.filter(row => (side === "old" ? row.oldLine : row.newLine) !== undefined)
      : hunk.lines;
    const start = rows.findIndex(row => (side === "old" ? row.oldLine : row.newLine) === line);
    if (start < 0) continue;
    const end = endLine === undefined ? start : rows.findIndex(row =>
      ((endSide ?? side) === "old" ? row.oldLine : row.newLine) === endLine);
    if (end < start) continue;
    if (end - start + 1 > maxSelectionLines) break;
    const required = rows.slice(start, end + 1);
    if (Buffer.byteLength(JSON.stringify(required)) > maxSelectionBytes) break;
    const context = rows.slice(Math.max(start - selectedContextLines, 0), end + selectedContextLines + 1);
    const lines = Buffer.byteLength(JSON.stringify(context)) <= maxSelectionBytes ? context : required;
    return { ...locator, status: "available" as const, lines };
  }
  return missing;
}
