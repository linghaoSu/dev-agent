import { describe, expect, it, vi } from "vitest";

import { GitLabResponseTooLargeError, type GitLabMergeRequestDetails, type GitLabMergeRequestDiffVersion } from "../packages/gitlab/src/client.ts";
import type { Task } from "../packages/shared/src/types.ts";
import { loadReviewQuestionContext } from "../apps/server/src/review-question-context.ts";
import { buildDockerLiveQuestionPrompt } from "../apps/server/src/runtime/docker/live-question-worker.ts";
import { createPrivateQuestionEvidenceReader } from "../apps/server/src/modules/review-view/question-evidence.ts";
import { reviewOverview, reviewViewAskFiles, reviewViewAskSelection, reviewViewAskSelections } from "../apps/server/src/modules/review-view/ask-selection.ts";
import type { ReviewViewRecord } from "../apps/server/src/store.ts";

const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const startSha = "c".repeat(40);
const mr: GitLabMergeRequestDetails = {
  id: 306, iid: 46, project_id: 1001, source_project_id: 3402, sha: headSha, state: "opened",
  diff_refs: { head_sha: headSha, base_sha: baseSha, start_sha: startSha },
};
const version: GitLabMergeRequestDiffVersion = {
  id: 9, merge_request_id: 306, state: "collected", head_commit_sha: headSha, base_commit_sha: baseSha, start_commit_sha: startSha,
};
const task = {
  id: "ask-1", trigger: "SESSION_ASK", agent: "codex", generation: 8, headSha,
  project: { id: 1001, pathWithNamespace: "group/project" }, mergeRequest: { iid: 46 },
  command: { kind: "ask", message: "Why does the check run here?" }, status: "RUNNING", payload: {},
} as Task;

function fixture() {
  const gitlab = {
    getMergeRequest: vi.fn(async () => mr),
    listMergeRequestDiffVersions: vi.fn(async () => [{ ...version, id: 10, base_commit_sha: "d".repeat(40) }, version]),
    getMergeRequestDiffVersion: vi.fn(async (): Promise<GitLabMergeRequestDiffVersion & { internal?: string }> => ({
      ...version, internal: "private-metadata",
      diffs: [
        { old_path: "src/run.ts", new_path: "src/run.ts", diff: "@@ -1 +1 @@\n-old\n+new" },
        { old_path: "generated.txt", new_path: "generated.txt", diff: "字".repeat(25_000) },
        { old_path: "large.txt", new_path: "large.txt", collapsed: true },
      ],
    })),
  };
  return { task, gitlab, stillCurrent: vi.fn(async () => true) };
}

describe("Project prompt for an approved terminal reply", () => {
  it("preserves the quoted turn and uses the current project's instructions before the reply contract", () => {
    const question = "Why did the guard run?";
    const preview = { text: "synthetic terminal input", answer: "synthetic terminal answer" };
    const existing = buildDockerLiveQuestionPrompt(question, preview);
    const updated = buildDockerLiveQuestionPrompt(question, preview, "Describe guards using the project glossary.");
    expect(updated).toMatch(/^## Project instructions\n/);
    expect(updated).toContain("Describe guards using the project glossary.");
    expect(updated.endsWith(existing)).toBe(true);
    expect(buildDockerLiveQuestionPrompt(question, preview, "")).toBe(existing);
    expect(buildDockerLiveQuestionPrompt(question, preview, "", "none")).toBe(existing);
    const chinese = buildDockerLiveQuestionPrompt(question, preview, "", "zh-CN");
    expect(chinese).toContain("使用简体中文");
    expect(chinese.endsWith(existing)).toBe(true);
    expect(JSON.parse(existing.split("\n")[1]!)).toEqual({ question, approvedTerminalTurn: preview });
  });
});

describe("AX MR /ask diff context", () => {
  const view: ReviewViewRecord = {
    id: "view", viewTaskId: "view-job", projectId: 1001, mergeRequestIid: 46, generation: 8,
    status: "READY", headSha, baseSha, startSha, reviewTaskId: "report-job", schemaVersion: 1,
    createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    diff: { baseSha, headSha, startSha, truncated: false, files: [{
      fileId: "run", oldPath: "src/run.ts", newPath: "src/run.ts", change: "modified", binary: false, generated: false,
      additions: 1, deletions: 1, truncated: false, oldLineCount: 1, newLineCount: 1, hunks: [{
        hunkId: "first", oldStart: 1, newStart: 1, oldLines: 1, newLines: 1, header: "",
        lines: [{ kind: "del", oldLine: 1, text: "old" }, { kind: "add", newLine: 1, text: "new" }],
      }],
    }] },
  };
  const range = { fileId: "run", baseSha, headSha, anchor: { hunkId: "first", side: "old", line: 1 } } as const;

  it("can start from the authorized review summary and a bounded pinned diff without an anchor", async () => {
    const result = reviewOverview(view, range);
    if (!result.ok) throw new Error(result.error);
    const selection = { ...result.selection, review: { title: "Role changes", summary: "Use the new roles." } };
    const evidence = await loadReviewQuestionContext({ ...fixture(), selection, chat: {} });
    const body = JSON.parse(evidence);
    expect(body).toMatchObject({ review: selection.review, mergeRequest: { baseSha, headSha, startSha }, incomplete: true });
    expect(body.files[0]).toMatchObject({ newPath: "src/run.ts", diff: "@@ -1 +1 @@\n-old\n+new" });
    expect(body.files[1].diff).toBe("字".repeat(25_000));
    expect(body.files[2]).toMatchObject({ newPath: "large.txt", truncated: true });
    expect(body).not.toHaveProperty("selection");
    expect(evidence).not.toContain("private-metadata");
    expect(reviewOverview(view, { ...range, headSha: "e".repeat(40) }).ok).toBe(false);
    await expect(loadReviewQuestionContext({ ...fixture(), selection })).rejects.toThrow("private question");
  });

  it("falls back to paged GitLab diffs for oversized chat snapshots and rejects a concurrent push", async () => {
    const input = fixture();
    const result = reviewViewAskSelections(view, { headSha, baseSha, selections: [range] });
    if (!result.ok) throw new Error(result.error);
    const items = [{ old_path: "src/run.ts", new_path: "src/run.ts", diff: "@@ -1 +1 @@\n-old\n+new" }];
    input.gitlab.getMergeRequestDiffVersion.mockRejectedValue(new GitLabResponseTooLargeError(8 * 1024 * 1024));
    const gitlab = { ...input.gitlab, listMergeRequestDiffs: async () => ({ items, truncated: false }) };
    const read = () => loadReviewQuestionContext({ ...input, gitlab, selection: result.selection, chat: {} });
    expect(JSON.parse(await read())).toMatchObject({ selections: [{ text: "old" }], files: [{ diff: items[0]!.diff }] });
    gitlab.getMergeRequest.mockResolvedValueOnce(mr).mockResolvedValueOnce({ ...mr, sha: "9".repeat(40) });
    await expect(read()).rejects.toThrow("changed while preparing");
  });

  it("revalidates the exact columns while retaining the rest of the pinned diff", async () => {
    const second = { ...range, anchor: { ...range.anchor, side: "new" as const }, startColumn: 2, endColumn: 3 };
    const input = { baseSha, headSha, selections: [range, second] };
    const result = reviewViewAskSelections(view, input);
    if (!result.ok) throw new Error(result.error);
    const { selection } = result;
    const evidence = await loadReviewQuestionContext({ ...fixture(), selection, chat: {} });
    expect(JSON.parse(evidence).selections).toMatchObject([
      { text: "old", position: { oldLine: 1 } },
      { text: "ew", position: { newLine: 1 }, startColumn: 2, endColumn: 3 },
    ]);
    expect(evidence).not.toContain("contentHash");
    const changed = fixture();
    changed.gitlab.getMergeRequestDiffVersion.mockResolvedValueOnce({
      ...version, diffs: [{ old_path: "src/run.ts", new_path: "src/run.ts", diff: "@@ -1 +1 @@\n-old\n+now" }],
    });
    await expect(loadReviewQuestionContext({ ...changed, selection, chat: {} })).rejects.toThrow("fragments");
    selection.selections[1]!.position.headSha = "f".repeat(40);
    await expect(loadReviewQuestionContext({ ...fixture(), selection, chat: {} })).rejects.toThrow("fragments");
  });

  it("limits file references to the current diff, with or without exact code fragments", async () => {
    const result = reviewOverview(view, range);
    if (!result.ok) throw new Error(result.error);
    const selected = reviewViewAskFiles(view, ["run"], result.selection);
    if (!selected.ok) throw new Error(selected.error);
    const selection = { ...result.selection, fileReferences: selected.fileReferences };
    const evidence = JSON.parse(await loadReviewQuestionContext({ ...fixture(), selection, chat: {} }));
    expect(evidence.files[0]).toEqual({ oldPath: "src/run.ts", newPath: "src/run.ts", diff: "@@ -1 +1 @@\n-old\n+new" });
    expect(evidence.files[1].newPath).toBe("generated.txt");
    expect(evidence).toMatchObject({ incomplete: true, review: result.selection.review,
      fileReferences: [{ newPath: "src/run.ts" }], mergeRequest: { headSha, baseSha, startSha, projectId: view.projectId } });
    const parts = reviewViewAskSelections(view, { baseSha, headSha, selections: [{ ...range, startColumn: 2, endColumn: 3 }] });
    if (!parts.ok) throw new Error(parts.error);
    const mixed = await loadReviewQuestionContext({ ...fixture(), chat: {},
      selection: { ...parts.selection, fileReferences: selected.fileReferences } });
    expect(JSON.parse(mixed)).toMatchObject({ files: evidence.files, selections: [{ text: "ld" }] });
    const moved = fixture();
    moved.gitlab.getMergeRequestDiffVersion.mockResolvedValueOnce({
      ...version, diffs: [{ old_path: "other.ts", new_path: "src/run.ts", diff: "@@ -1 +1 @@\n-old\n+new" }],
    });
    await expect(loadReviewQuestionContext({ ...moved, chat: {}, selection })).rejects.toThrow("selected files");
    await expect(loadReviewQuestionContext({ ...fixture(), selection })).rejects.toThrow("selected files");
    const stale = { ...view, diff: { ...view.diff!, startSha: "0".repeat(40) } };
    expect(reviewViewAskFiles(stale, ["run"], result.selection)).toEqual({ ok: false, error: "review_view_stale" });
  });

  it("binds a large hunk to both sides without serializing its contents as an excerpt", async () => {
    const result = reviewOverview(view, range);
    if (!result.ok) throw new Error(result.error);
    const large = structuredClone(view);
    const hunk = large.diff!.files[0]!.hunks[0]!;
    hunk.newLines = 420;
    delete hunk.lines;
    const focus = { fileId: "run", hunkId: hunk.hunkId };
    const resolved = reviewViewAskFiles(large, [], result.selection, [focus]);
    if (!resolved.ok) throw new Error(resolved.error);
    const selection = { ...result.selection, fileReferences: resolved.fileReferences };
    const input = fixture();
    input.gitlab.getMergeRequestDiffVersion.mockResolvedValueOnce({
      ...version, diffs: [{ old_path: "src/run.ts", new_path: "src/run.ts", collapsed: true }],
    });
    const evidence = JSON.parse(await loadReviewQuestionContext({ ...input, selection, chat: {} }));
    expect(evidence.fileReferences).toEqual([{ oldPath: "src/run.ts", newPath: "src/run.ts",
      hunk: { hunkId: "first", oldStart: 1, oldLines: 1, newStart: 1, newLines: 420 } }]);
    expect(evidence.incomplete).toBe(true);
    expect(reviewViewAskFiles(view, Array(8).fill("run"), result.selection, [focus]).ok).toBe(false);
  });

  it("uses the whole PR for a single declaration, excluding internal and foreign notes", async () => {
    const result = reviewViewAskSelections(view, { baseSha, headSha, selections: [{ ...range, startColumn: 1, endColumn: 3 }] });
    if (!result.ok) throw new Error(result.error);
    const note = { id: 1, project_id: 1001, noteable_iid: 46, noteable_id: 306, noteable_type: "MergeRequest",
      system: false, internal: false, body: "Check retries", position: { new_path: "service.ts", new_line: 5 } };
    const input = fixture();
    const gitlab = {
      ...input.gitlab,
      getMergeRequest: async () => ({ ...mr, title: "Retry failed reads", description: "Keep results available\nTEST_AUTH=secret" }),
      listMergeRequestCommits: async () => [{ id: headSha, message: "Add fallback", author_email: "private@example.test" }],
      listMergeRequestContextPages: async () => ({ notes: [note, { ...note, id: 2, internal: true, body: "private note" },
        { ...note, id: 3, noteable_id: 999, body: "foreign note" }], discussions: [{ id: 4, notes: [note] }], pagesTruncated: false }),
      getMergeRequestDiffVersion: async () => ({ ...version, diffs: [
        { old_path: "service.ts", new_path: "service.ts", diff: "@@ -1 +1 @@\n-return false\n+return fetch()" },
        { old_path: "src/run.ts", new_path: "src/run.ts", diff: "@@ -1 +1,2 @@\n-old\n+new\n+retry()" },
      ] }),
    };
    const evidence = await loadReviewQuestionContext({ ...input, gitlab, selection: result.selection, chat: { integrationParamPrefixes: ["TEST_"] } });
    expect(JSON.parse(evidence)).toMatchObject({ incomplete: false, mergeRequest: { title: "Retry failed reads" },
      description: expect.stringContaining("Keep results available"), commits: [{ message: "Add fallback" }],
      notes: [{ body: "Check retries", line: 5 }], selections: [{ text: "old" }],
      files: [{ diff: expect.stringContaining("retry()") }, { diff: expect.stringContaining("fetch()") }] });
    expect(evidence).not.toMatch(/private|foreign|secret/);
  });

  it("keeps implementation around a late selection under the actual JSON byte budget", async () => {
    const selected = reviewViewAskSelection(view, range);
    if (!selected.ok) throw new Error(selected.error);
    const input = fixture();
    input.gitlab.getMergeRequestDiffVersion.mockResolvedValueOnce({ ...version, diffs: [
      { old_path: "big", new_path: "big", diff: "x".repeat(9000) },
      { old_path: "src/run.ts", new_path: "src/run.ts", diff: "@@ -1,2 +1 @@\n-old\n+early()\n " + "字".repeat(5000) + "\n@@ -7 +6 @@\n-old\n+fallback()" },
    ] });
    const selection = { ...selected.selection, anchor: { ...range.anchor, line: 7 },
      position: { ...selected.selection.position, oldLine: 7 } };
    const evidence = await loadReviewQuestionContext({ ...input, selection, chat: { maxBytes: 2048 } });
    expect(Buffer.byteLength(evidence)).toBeLessThanOrEqual(2048);
    const body = JSON.parse(evidence);
    expect(body.incomplete).toBe(true);
    expect(body.files[0].diff).toContain("fallback()");
    expect(body.files[1]).toMatchObject({ newPath: "big", truncated: true });
  });

  it("rejects invalid later ranges, split surrogate pairs and combined oversize selections", () => {
    const copy = structuredClone(view);
    const line = copy.diff!.files[0]!.hunks[0]!.lines![0]!;
    line.text = "😀" + "x".repeat(8192);
    const valid = { ...range, startColumn: 1, endColumn: 2 };
    for (const bad of [range, { ...valid, startColumn: 2 }, { ...valid, endColumn: 1 },
      { ...valid, endColumn: 9000 }, { ...valid, endColumn: undefined }, { ...range, fileId: "missing" },
      { ...range, anchor: { ...range.anchor, endLine: 1, endSide: "new" as const } }]) {
      expect(reviewViewAskSelections(copy, { baseSha, headSha, selections: [range, bad] }).ok).toBe(false);
    }
    expect(reviewViewAskSelections(copy, { baseSha, headSha, selections: [range, valid] }).ok).toBe(true);
  });

  it("keeps deleted and mixed-side lines attached to their own commits within the selected hunk", async () => {
    const oldLine = reviewViewAskSelection(view, range);
    expect(oldLine).toMatchObject({ ok: true, selection: {
      anchor: { side: "old", line: 1 }, position: { baseSha, headSha, oldLine: 1 },
    } });
    if (!oldLine.ok) throw new Error("missing selection");
    expect(oldLine.selection.position.newLine).toBeUndefined();
    const selected = reviewViewAskSelection(view, { ...range, anchor: { ...range.anchor, endSide: "new", endLine: 1 } });
    if (!selected.ok) throw new Error("missing range");
    expect(selected.selection.position.lineRange).toMatchObject({ start: { type: "old" }, end: { type: "new" } });
    const input = fixture();
    const first = await loadReviewQuestionContext({ ...input, selection: selected.selection });
    const second = await loadReviewQuestionContext({ ...fixture(), selection: selected.selection });
    expect(first).toBe(second);
    expect(JSON.parse(first).mergeRequest.selection).toEqual({
      anchor: selected.selection.anchor, position: selected.selection.position, status: "available",
      lines: [{ kind: "-", oldLine: 1, text: "old" }, { kind: "+", newLine: 1, text: "new" }],
    });
  });

  it("preserves selected lines from a late, oversized renamed file and ignores extra anchor fields", async () => {
    const oldPath = "src/old.ts";
    const newPath = "src/replacement.ts";
    const line = 90_000;
    const file = view.diff!.files[0]!;
    const hunk = file.hunks[0]!;
    const renamed: ReviewViewRecord = { ...view, diff: { ...view.diff!, files: [
      { ...file, change: "renamed", oldPath, newPath, hunks: [{ ...hunk, oldStart: line, newStart: line,
        lines: [{ kind: "del", oldLine: line, text: "old selected" }, { kind: "add", newLine: line, text: "new selected" }],
      }] },
    ] } };
    const anchor = { ...range.anchor, line, endLine: line, endSide: "new" as const, untrusted: "omit this key" };
    const selected = reviewViewAskSelection(renamed, { ...range, anchor });
    if (!selected.ok) throw new Error("missing rename selection");
    const input = fixture();
    input.gitlab.getMergeRequestDiffVersion.mockResolvedValueOnce({ ...version, internal: "",
      diffs: [
        ...Array.from({ length: 7 }, (_, index) => ({
          old_path: `before-${index}.ts`, new_path: `before-${index}.ts`, diff: "x".repeat(60_000),
        })),
        { old_path: oldPath, new_path: newPath,
          diff: "@@ -1 +1 @@\n-" + "X".repeat(70_000) + `\n+unrelated\n@@ -${line} +${line} @@\n-old selected\n+new selected` },
      ],
    });
    const context = JSON.parse(await loadReviewQuestionContext({ ...input, selection: selected.selection }));
    expect(context.mergeRequest.selection).toMatchObject({
      status: "available", position: { oldPath, newPath },
      lines: [{ oldLine: line, text: "old selected" }, { newLine: line, text: "new selected" }],
    });
    expect(context.mergeRequest.selection.anchor).not.toHaveProperty("untrusted");
    expect(context.files.some((entry: { newPath: string }) => entry.newPath === newPath)).toBe(false);
  });

  it("keeps the selected rows when a neighboring line exceeds the context budget", async () => {
    const selected = reviewViewAskSelection(view, { ...range, anchor: { ...range.anchor, endSide: "new", endLine: 1 } });
    if (!selected.ok) throw new Error("missing selection");
    const input = fixture();
    input.gitlab.getMergeRequestDiffVersion.mockResolvedValueOnce({
      ...version, internal: "", diffs: [{
        old_path: "src/run.ts", new_path: "src/run.ts",
        diff: "@@ -1,2 +1,2 @@\n-old\n+new\n " + "X".repeat(17 * 1024),
      }],
    });
    const context = JSON.parse(await loadReviewQuestionContext({ ...input, selection: selected.selection }));
    expect(context.mergeRequest.selection).toMatchObject({
      status: "available", lines: [{ oldLine: 1, text: "old" }, { newLine: 1, text: "new" }],
    });
  });

  it("refuses a stale or mismatched comparison before reading any selected code", async () => {
    const anotherSha = "e".repeat(40);
    expect(reviewViewAskSelection(view, { ...range, baseSha: anotherSha })).toMatchObject({ error: "review_view_stale" });
    expect(reviewViewAskSelection(view, { ...range, headSha: anotherSha })).toMatchObject({ error: "review_view_stale" });
    expect(reviewViewAskSelection(view, { ...range, fileId: "other-file" })).toMatchObject({ error: "review_view_file_selection_not_found" });
    const selected = reviewViewAskSelection(view, range);
    if (!selected.ok) throw new Error("missing selection");
    const input = fixture();
    input.gitlab.getMergeRequest.mockResolvedValue({ ...mr, diff_refs: { ...mr.diff_refs, base_sha: anotherSha } });
    await expect(loadReviewQuestionContext({ ...input, selection: selected.selection })).rejects.toThrow("selection does not match");
    expect(input.gitlab.listMergeRequestDiffVersions).not.toHaveBeenCalled();
  });

  it("reports unavailable selected evidence when GitLab omits the selected file", async () => {
    const selected = reviewViewAskSelection(view, range);
    if (!selected.ok) throw new Error("missing selection");
    const input = fixture();
    input.gitlab.getMergeRequestDiffVersion.mockResolvedValueOnce({ ...version, internal: "",
      diffs: [{ old_path: "src/run.ts", new_path: "src/run.ts", diff: "", collapsed: true }],
    });
    const context = JSON.parse(await loadReviewQuestionContext({ ...input, selection: selected.selection }));
    expect(context.mergeRequest.selection).toMatchObject({
      status: "unavailable", reason: "selected_lines_not_in_gitlab_diff",
    });
    expect(context.mergeRequest.selection).not.toHaveProperty("lines");
  });

  it("reloads the persisted owner and sends the selected evidence with cross-file context", async () => {
    const selected = reviewViewAskSelection(view, range);
    if (!selected.ok) throw new Error("missing selection");
    const input = fixture();
    const task = { ...input.task, privateReviewQuestion: true as const, runOwner: "running-owner" };
    const load = vi.fn(async () => ({ questionId: "private", gitlabUserId: 77, question: "Why?",
      selection: selected.selection, stagedExecution: null }));
    const authenticateUserId = vi.fn(async () => ({ id: 77, username: "viewer", scopes: ["read_api"],
      accessToken: "synthetic-access-token", accessTokenExpiresAt: "2030-01-01T00:00:00Z" }));
    const projectAccess = vi.fn(async () => 20);
    const gitlabForUser = vi.fn(() => input.gitlab);
    const read = createPrivateQuestionEvidenceReader({ questions: { load }, userAuth: { authenticateUserId },
      projectAccess, gitlabForUser });

    const evidence = await read(task, task.runOwner);
    expect(authenticateUserId).toHaveBeenCalledWith(77);
    expect(gitlabForUser).toHaveBeenCalledWith(expect.objectContaining({ id: 77 }));
    expect(JSON.parse(evidence!)).toMatchObject({ selection: { status: "available", lines: [{ kind: "-", oldLine: 1, text: "old" }] } });
    expect(JSON.parse(evidence!).files.map((file: { newPath: string }) => file.newPath)).toEqual(["src/run.ts", "generated.txt", "large.txt"]);
    expect(evidence).not.toContain("synthetic-access-token");
    projectAccess.mockResolvedValueOnce(10);
    const count = input.gitlab.getMergeRequest.mock.calls.length;
    await expect(read(task, task.runOwner)).resolves.toBeUndefined();
    expect(input.gitlab.getMergeRequest).toHaveBeenCalledTimes(count);
    input.gitlab.getMergeRequestDiffVersion.mockResolvedValueOnce({ ...version, internal: "", diffs: [] });
    await expect(read(task, task.runOwner)).rejects.toThrow("selected lines are unavailable");
  });

  it("reads only the pinned diff version and returns bounded evidence", async () => {
    const input = fixture();
    const askContext = await loadReviewQuestionContext(input);
    expect(input.gitlab.getMergeRequestDiffVersion).toHaveBeenCalledWith(1001, 46, 9, expect.any(AbortSignal));
    expect(input.stillCurrent).toHaveBeenCalledTimes(2);
    expect(JSON.parse(askContext)).toEqual({
      mergeRequest: { projectId: 1001, iid: 46, generation: 8, versionId: 9, headSha, baseSha, startSha, incomplete: true, omittedFiles: 2 },
      files: [{ oldPath: "src/run.ts", newPath: "src/run.ts", diff: "@@ -1 +1 @@\n-old\n+new" }],
    });
  });

  it("keeps proven empty changes and counts omitted patches", async () => {
    const input = fixture();
    const file = { old_path: "src/old.ts", new_path: "src/new.ts", diff: "", collapsed: false, too_large: false };
    input.gitlab.getMergeRequestDiffVersion.mockResolvedValueOnce({ ...version, diffs: [
      { ...file, renamed_file: true },
      { ...file, old_path: "empty-new", new_path: "empty-new", new_file: true },
      { ...file, old_path: "empty-old", new_path: "empty-old", deleted_file: true },
      { ...file }, // An empty patch alone does not prove a structural change.
      { ...file, renamed_file: true, collapsed: true },
      { ...file, renamed_file: true, too_large: true },
      { ...file, renamed_file: true, old_path: "a".repeat(65_536) },
      { ...file, renamed_file: true, collapsed: undefined },
    ] });
    const result = JSON.parse(await loadReviewQuestionContext(input));
    expect(result.mergeRequest).toMatchObject({ incomplete: true, omittedFiles: 5 });
    expect(result.files).toEqual([
      { oldPath: "src/old.ts", newPath: "src/new.ts", diff: "", renamedFile: true },
      { oldPath: "empty-new", newPath: "empty-new", diff: "", newFile: true },
      { oldPath: "empty-old", newPath: "empty-old", diff: "", deletedFile: true },
    ]);
  });

  it("rejects a response for another MR or diff version and never accepts a foreign source", async () => {
    const input = fixture();
    input.gitlab.getMergeRequestDiffVersion.mockResolvedValueOnce({
      ...await input.gitlab.getMergeRequestDiffVersion(), merge_request_id: 307,
    });
    await expect(loadReviewQuestionContext(input)).rejects.toThrow("does not match the pinned merge request version");
    input.gitlab.getMergeRequest.mockResolvedValueOnce({ ...mr, project_id: 3402 });
    await expect(loadReviewQuestionContext(input)).rejects.toThrow("diff refs do not match");
  });

  it("marks the entire pinned version omitted when the GitLab response exceeds its byte budget", async () => {
    const input = fixture();
    input.gitlab.getMergeRequestDiffVersion.mockRejectedValueOnce(new GitLabResponseTooLargeError(8 * 1024 * 1024));
    const context = JSON.parse(await loadReviewQuestionContext(input));
    expect(context).toEqual({
      mergeRequest: { projectId: 1001, iid: 46, generation: 8, versionId: 9, headSha, baseSha, startSha,
        incomplete: true, omittedFiles: null, omittedReason: "gitlab_response_too_large" },
      files: [],
    });
    expect(input.stillCurrent).toHaveBeenCalledTimes(2);
    input.gitlab.getMergeRequestDiffVersion.mockRejectedValueOnce(new GitLabResponseTooLargeError(8 * 1024 * 1024));
    input.gitlab.getMergeRequest.mockResolvedValueOnce(mr).mockResolvedValueOnce({ ...mr, id: 307 });
    await expect(loadReviewQuestionContext(input)).rejects.toThrow("changed while preparing its diff");
  });

  it("rejects a push during the read and a local owner losing their claim", async () => {
    const input = fixture();
    input.gitlab.getMergeRequest.mockResolvedValueOnce(mr).mockResolvedValueOnce({ ...mr, sha: "9".repeat(40) });
    await expect(loadReviewQuestionContext(input)).rejects.toThrow("changed while preparing");
    input.stillCurrent.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(loadReviewQuestionContext(input)).rejects.toThrow("generation or task claim changed");
  });
});
