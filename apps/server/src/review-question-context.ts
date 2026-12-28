import { GitLabResponseTooLargeError, type GitLabClient, type GitLabFileDiff, type GitLabMergeRequestDetails, type GitLabMergeRequestDiffVersion } from "@ci-agent/gitlab";
import { createPatternRedactor, type Task } from "@ci-agent/shared";

import type { ReviewViewAskSelection } from "./ports/review-view-question.ts";
import { fragmentReader, maxFragments, maxSelectionBytes, maxSelectionLines } from "./review-question-fragment.ts";
import { inspectIntegrationDescription } from "./gitlab-context.ts";
import { parseUnifiedDiff } from "./gitlab-unified-diff.ts";

export type GitLabAskReader = Pick<GitLabClient, "getMergeRequest" | "listMergeRequestDiffVersions" | "getMergeRequestDiffVersion">
  & Partial<Pick<GitLabClient, "listMergeRequestContextPages" | "listMergeRequestCommits" | "listMergeRequestDiffs" |
    "downloadProjectFileRaw" | "downloadMergeRequestRawDiff" | "searchReviewCode">>;
interface ChatOptions {
  maxBytes?: number;
  integrationParamPrefixes?: string[];
  validateOnly?: boolean;
  read?: (gitlab: GitLabAskReader, files: GitLabFileDiff[], incomplete: boolean, signal: AbortSignal) => Promise<void>;
  snapshot?: (read: () => Promise<ChatActivity>) => Promise<ChatActivity>;
}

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
  chat?: ChatOptions;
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
  const binding = { projectId, iid, generation: task.generation, versionId: version.id, headSha,
    baseSha: refs.base_sha, startSha: refs.start_sha };
  let filesInVersion = response.omittedAll ? [] : response.detail.diffs!;
  let incomplete = response.omittedAll || response.detail.state === "overflow";
  if (input.chat && incomplete && gitlab.listMergeRequestDiffs) {
    const page = await gitlab.listMergeRequestDiffs(projectId, iid, { signal });
    filesInVersion = page.items;
    incomplete = page.truncated;
  }
  let chat: string | undefined;
  if (input.chat && selection) {
    const focus = chatFocus(selection, filesInVersion, binding);
    const options = input.chat;
    await options.read?.(gitlab, filesInVersion, incomplete, signal);
    chat = options.validateOnly ? "" : await chatEvidence(filesInVersion, selection, binding, focus, options,
      incomplete,
      () => chatActivity(gitlab, projectId, iid, mr, signal, options.integrationParamPrefixes));
  }
  const current = await gitlab.getMergeRequest(projectId, iid, signal);
  if (!sameOpenMr(current) || current.id !== mergeRequestId || current.diff_refs?.base_sha !== refs.base_sha ||
      current.diff_refs?.start_sha !== refs.start_sha) {
    throw new Error("AX /ask merge request changed while preparing its diff");
  }
  await assertCurrent();

  if (chat !== undefined) return chat;
  if (selection?.fileReferences) throw new Error("The selected files require a private question");
  if (selection?.scope === "review" || selection?.selections) throw new Error("Review overview requires a private question");
  const selected = selection ? evidenceForSelection(selection, filesInVersion) : undefined;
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

// Explicit references select the focus of this turn. They never narrow the MR evidence.
function chatFocus(selection: ReviewViewAskSelection, files: GitLabFileDiff[], binding: { baseSha: string; headSha: string; startSha: string }) {
  const focus: { selection?: ReturnType<typeof evidenceForSelection>; selections?: unknown[]; fileReferences?: unknown[] } = {};
  if (selection.fileReferences) {
    const count = selection.scope === "review" ? 0 : selection.selections?.length ?? 1;
    if (!selection.fileReferences.length || count + selection.fileReferences.length > maxFragments) {
      throw new Error("Invalid number of selected files");
    }
    focus.fileReferences = selection.fileReferences.map(({ oldPath, newPath, hunk }) => {
      // Whole-file and hunk locators need no inline patch. GitLab may only provide it via raw diff.
      const matches = files.filter(file => file?.old_path === oldPath && file.new_path === newPath);
      if (matches.length !== 1) throw new Error("The selected files are unavailable in the pinned GitLab diff");
      return { oldPath, newPath, ...(hunk && { hunk }) };
    });
  }
  if (selection.selections) {
    const unavailable = new Error("The selected fragments are unavailable in the pinned GitLab diff");
    if (!selection.selections.length ||
        selection.selections.length > maxFragments) throw unavailable;
    const read = fragmentReader();
    focus.selections = selection.selections.map(part => {
      const { position, anchor, startColumn, endColumn } = part;
      if (position.baseSha !== binding.baseSha || position.startSha !== binding.startSha ||
          position.headSha !== binding.headSha) throw unavailable;
      const file = selectedFile(position, files);
      if (!file) throw unavailable;
      for (const hunk of parseUnifiedDiff(file.diff!)) {
        const clip = read(hunk.lines, part);
        if (!clip) continue;
        if (clip.contentHash !== part.contentHash) throw unavailable;
        return { anchor, position, startColumn, endColumn, text: clip.text };
      }
      throw unavailable;
    });
  } else if (selection.scope !== "review") {
    const selected = evidenceForSelection(selection, files, true);
    if (selected.status !== "available") throw new Error("The selected lines are unavailable in the pinned GitLab diff");
    focus.selection = selected;
  }
  return focus;
}

async function chatActivity(gitlab: GitLabAskReader, projectId: number, iid: number, mr: GitLabMergeRequestDetails,
  signal: AbortSignal, integrationParamPrefixes: string[] = []) {
  const [pages, commits] = await Promise.all([
    gitlab.listMergeRequestContextPages?.(projectId, iid, signal),
    gitlab.listMergeRequestCommits?.(projectId, iid, { signal }),
  ]);
  const notes = new Map<string, { body: string; path?: string; line?: number; resolved?: boolean }>();
  for (const note of [...(pages?.notes ?? []), ...(pages?.discussions.flatMap(d => d.notes ?? []) ?? [])]) {
    // A shared answer must never draw on internal notes, drafts or another MR.
    if (note.project_id !== projectId || note.noteable_id !== mr.id || note.noteable_iid !== iid ||
        note.noteable_type !== "MergeRequest" || note.system !== false || !note.body ||
        note.internal === true || note.confidential === true || !(note.internal === false || note.confidential === false)) continue;
    const pos = note.position;
    notes.set(String(note.id), { body: note.body, path: pos?.new_path ?? pos?.old_path,
      line: pos?.new_line ?? pos?.old_line, resolved: note.resolved });
  }
  const { title, description, source_branch, target_branch, labels } = mr;
  const redacted = inspectIntegrationDescription(description, integrationParamPrefixes).redacted;
  return {
    metadata: { title, sourceBranch: source_branch, targetBranch: target_branch, labels },
    description: createPatternRedactor().redact(redacted),
    notes: [...notes.values()],
    commits: commits?.map(({ id, message, title }) => ({ id, message: message ?? title })) ?? [],
    incomplete: Boolean(pages?.pagesTruncated || (commits && commits.length >= 1000)),
  };
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

export type ChatActivity = Awaited<ReturnType<typeof chatActivity>>;

async function chatEvidence(files: GitLabFileDiff[], selection: ReviewViewAskSelection, binding: object,
  focus: ReturnType<typeof chatFocus>, options: ChatOptions, incomplete: boolean, read: () => Promise<ChatActivity>) {
  const maxBytes = options.maxBytes ?? 128 * 1024;
  const header = { review: selection.review, ...focus, description: "", commits: [], notes: [], incomplete: false, files: [] };
  const paths = new Set(selection.fileReferences?.map(file => file.newPath));
  if (selection.scope !== "review") paths.add(selection.position.newPath);
  for (const part of selection.selections ?? []) paths.add(part.position.newPath);
  const patches = files.filter(file => file?.old_path && file.new_path).map(file => {
    const entry = { oldPath: file.old_path, newPath: file.new_path,
      diff: file.collapsed || file.too_large || typeof file.diff !== "string" ? undefined : file.diff };
    return { entry, focused: paths.has(entry.newPath), size: jsonBytes(entry) + 1 };
  });
  const codeBytes = patches.reduce((sum, patch) => sum + patch.size, 0);
  // Snapshot only bounded, public activity. The pinned code and access checks stay live.
  async function prepare(snapshot?: ChatActivity) {
    const activity = snapshot ?? await read();
    const available = maxBytes - jsonBytes({ ...header, mergeRequest: { ...binding, ...activity.metadata } }) - 1;
    let extra = Math.max(available - codeBytes, Math.floor(available / 4));
    const description = clipText(activity.description, extra, 0);
    extra -= jsonBytes(description) - 2;
    let omitted = activity.incomplete || description !== activity.description;
    function include(value: unknown) {
      const size = jsonBytes(value) + 1;
      if (size > extra) { omitted = true; return false; }
      extra -= size;
      return true;
    }
    const notes = activity.notes.filter(include);
    const commits = activity.commits.filter(include);
    return { metadata: activity.metadata, description, notes, commits, incomplete: omitted };
  }
  const saved = await (options.snapshot ? options.snapshot(prepare) : prepare());
  // Refit the same public activity for a read continuation without picking up later edits.
  const activity = options.read && options.snapshot ? await prepare(saved) : saved;
  const result = { mergeRequest: { ...binding, ...activity.metadata }, ...header,
    description: activity.description, commits: activity.commits, notes: activity.notes,
    incomplete: incomplete || activity.incomplete || patches.length !== files.length,
    files: [] as { oldPath: string; newPath: string; diff?: string; truncated?: boolean }[] };
  let remaining = maxBytes - jsonBytes(result) - 1;
  if (remaining < 0) throw new Error("The selected evidence exceeds the review chat budget");

  // When a patch is too large, split the available bytes across files. Small complete
  // patches leave their unused allowance for larger ones. Always leave room for callers.
  const fits = codeBytes <= remaining;
  patches.sort((a, b) => Number(b.focused) - Number(a.focused) || (fits ? 0 : a.size - b.size));
  let focusedCount = patches.filter(patch => patch.focused).length;
  const otherBytes = patches.reduce((sum, patch) => sum + (patch.focused ? 0 : patch.size), 0);
  const reserve = Math.min(otherBytes, Math.floor(remaining / 3));
  for (const [index, { entry, focused, size }] of patches.entries()) {
    const budget = fits ? remaining : Math.floor(focused
      ? (remaining - reserve) / focusedCount-- : remaining / (patches.length - index));
    if (entry.diff !== undefined && size <= budget) {
      result.files.push(entry);
      remaining -= size;
      continue;
    }
    result.incomplete = true;
    const clipped = { ...entry, diff: "", truncated: true };
    const room = budget - jsonBytes(clipped) - 1;
    if (room < 0) {
      if (focused) throw new Error("The selected files exceed the review chat budget");
      continue;
    }
    if (entry.diff) {
      const part = selection.selections?.find(item => item.position.newPath === entry.newPath)
        ?? (selection.scope !== "review" && selection.position.newPath === entry.newPath ? selection : undefined);
      const range = selection.fileReferences?.find(file => file.hunk && file.newPath === entry.newPath)?.hunk;
      const focus = part?.anchor ?? (range && (range.newLines
        ? { side: "new" as const, line: range.newStart } : { side: "old" as const, line: range.oldStart }));
      clipped.diff = clipText(entry.diff, room, focus ? lineOffset(entry.diff, focus) : 0);
    }
    result.files.push(clipped);
    remaining -= jsonBytes(clipped) + 1;
  }
  return JSON.stringify(result) + "\n";
}

function lineOffset(diff: string, anchor: Pick<SelectedCode["anchor"], "side" | "line">) {
  const key = anchor.side === "old" ? "oldLine" : "newLine";
  let offset = 0;
  parseUnifiedDiff(diff, (row, start) => {
    if (row[key] === anchor.line) offset = start;
  });
  return offset;
}

function clipText(diff: string, bytes: number, at: number) {
  let length = Math.min(diff.length, bytes);
  while (length > 0) {
    const start = Math.max(0, Math.min(at - Math.floor(length / 3), diff.length - length));
    const text = diff.slice(start, start + length);
    const size = jsonBytes(text) - 2;
    if (size <= bytes) return text;
    length = Math.floor(length * bytes / size);
  }
  return "";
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
