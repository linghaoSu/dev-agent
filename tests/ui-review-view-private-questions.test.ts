import { afterEach, describe, expect, it, vi } from "vitest";

import type { DiffFile, DiffHunk } from "../packages/shared/src/index.ts";
import { dragTo, extendLineSelection, selectionAnchor } from "../apps/web/src/views/review/comments.ts";
import { cancelPrivateQuestion, pastePrivateImages, listPrivateQuestions, postPrivateQuestion, questionAnchorLabel, questionAttempt, questionDraftScope, questionFileReference, questionRevision, recoverQuestionSelections, sameQuestionRevision } from "../apps/web/src/views/review/private-questions.ts";

const headSha = "a".repeat(40), baseSha = "b".repeat(40), startSha = "c".repeat(40);
const diff = { headSha, baseSha, startSha };
const view = { id: "view", headSha, viewTaskId: "view-task", status: "READY" as const };
const currentUser = { username: "reader", name: "Reader" };
const hunk = { hunkId: "f1.h1", lines: [
  { kind: "context", oldLine: 7, newLine: 9, text: "first" },
  { kind: "context", oldLine: 8, newLine: 10, text: "last" },
] } as DiffHunk;

function response(privateQuestions?: boolean) {
  return { currentUser, view, diff, capabilities: { comment: false, privateQuestions } };
}

afterEach(() => vi.unstubAllGlobals());

describe("review view private question contract", () => {
  it("honors the explicit server capability even when comments are unavailable", () => {
    expect(questionRevision(response())).toBeNull();
    expect(questionRevision(response(false))).toBeNull();
    expect(questionRevision({ ...response(true), currentUser: null })).toBeNull();
    expect(questionRevision(response(true))).toEqual({ ...diff, viewTaskId: view.viewTaskId });
    expect(questionRevision({ ...response(true), view: { ...response(true).view, status: "SUPERSEDED" } })).toBeNull();
  });

  it("isolates unsent questions by viewer, project, review and exact diff even when file and line IDs match", () => {
    const target = { ...view, projectId: 25, mergeRequestIid: 3 };
    const revision = questionRevision(response(true))!;
    const scope = questionDraftScope("reader", target, revision);
    expect(questionDraftScope("reader", target, { ...revision })).toBe(scope);
    expect(questionDraftScope("other", target, revision)).not.toBe(scope);
    expect(questionDraftScope("reader", { ...target, projectId: 27 }, revision)).not.toBe(scope);
    expect(questionDraftScope("reader", { ...target, mergeRequestIid: 4 }, revision)).not.toBe(scope);
    expect(questionDraftScope("reader", { ...target, id: "regenerated" }, revision)).not.toBe(scope);
    expect(questionDraftScope("reader", target, null)).not.toBe(scope);
    for (const field of ["headSha", "baseSha", "startSha", "viewTaskId"]) {
      expect(questionDraftScope("reader", target, { ...revision, [field]: "changed" })).not.toBe(scope);
    }
  });

  it.each(["old", "new"] as const)("keeps the selected %s side when the same lines exist on both sides", side => {
    const selection = dragTo(hunk, { hunkId: hunk.hunkId, start: 0, end: 0, questionSide: side }, hunk.hunkId, 1);
    expect(selectionAnchor(hunk, selection, true)).toEqual({
      hunkId: hunk.hunkId, side, line: side === "old" ? 7 : 9, endLine: side === "old" ? 8 : 10,
    });
    expect(selectionAnchor(hunk, selection)?.side).toBe("new");
  });

  it("shares a stacked deletion-to-addition range without locking it to the question's first side", () => {
    const replacement = { ...hunk, lines: [
      { kind: "del", oldLine: 7, text: "old" },
      { kind: "add", newLine: 9, text: "new" },
    ] } satisfies DiffHunk;
    const start = { hunkId: hunk.hunkId, start: 0, end: 0, questionSide: "old" } as const;
    const stacked = dragTo(replacement, start, hunk.hunkId, 1);
    expect(stacked.end).toBe(1);
    const mixed = { hunkId: hunk.hunkId, side: "old", line: 7, endSide: "new", endLine: 9 };
    expect(selectionAnchor(replacement, stacked)).toEqual(mixed);
    expect(selectionAnchor(replacement, stacked, true)).toEqual(mixed);
    const split = { ...start, side: "old" } as const;
    expect(dragTo(replacement, split, hunk.hunkId, 1, "new")).toBe(split);
  });

  it("restarts a split Shift selection across columns and extends it within a column", () => {
    const prior = { hunkId: hunk.hunkId, start: 0, end: 0, side: "old", questionSide: "old" } as const;
    expect(extendLineSelection(prior, hunk.hunkId, 1, true, "new", "new")).toEqual({
      hunkId: hunk.hunkId, start: 1, end: 1, side: "new", questionSide: "new",
    });
    expect(extendLineSelection(prior, hunk.hunkId, 1, true, "old", "old")).toEqual({ ...prior, end: 1 });
  });

  it("labels a previous-side answer with the path that owned the selected line", () => {
    const renamed = { oldPath: "previous.ts", newPath: "current.ts" };
    expect(questionAnchorLabel(renamed, "file", { hunkId: hunk.hunkId, side: "old", line: 7 })).toContain("previous.ts");
    expect(questionAnchorLabel(renamed, "file", { hunkId: hunk.hunkId, side: "new", line: 9 })).toContain("current.ts");
  });

  it("generates a version 4 UUID without randomUUID and reuses it on retry", () => {
    const getRandomValues = vi.fn()
      .mockImplementationOnce((bytes: Uint8Array) => bytes.fill(0xff))
      .mockImplementationOnce((bytes: Uint8Array) => bytes.fill(0));
    vi.stubGlobal("crypto", { getRandomValues });

    const first = questionAttempt(null, "first selection and question");
    expect(first.id).toBe("ffffffff-ffff-4fff-bfff-ffffffffffff");
    expect(questionAttempt(first, "first selection and question")).toBe(first);
    expect(getRandomValues).toHaveBeenCalledTimes(1);
    expect(questionAttempt(first, "different selection or question").id).toBe("00000000-0000-4000-8000-000000000000");
    expect(getRandomValues).toHaveBeenCalledTimes(2);
  });

  it("sends only the requested anchor, original revision, question and retry ID", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, id: "question" }), { status: 202 }));
    vi.stubGlobal("fetch", fetch);
    const revision = questionRevision(response(true))!;
    const anchor = { hunkId: "f1.h1", side: "old" as const, line: 7, endLine: 8 };
    const requestId = "c35975bf-e286-48d6-8648-5c4f58602b91";
    const selection = { ...revision, label: "previous.ts:−7–−8", fileId: "f1", anchor, excerpt: "local source" };
    await expect(postPrivateQuestion("test/view", selection, "Why?", requestId)).resolves.toBe("question");
    const [url, opts] = fetch.mock.calls[0]!;
    expect(url).toBe("/api/review-views/test%2Fview/questions");
    expect(JSON.parse(opts.body)).toEqual({ ...revision, fileId: "f1", anchor, question: "Why?", requestId });
    expect(sameQuestionRevision(selection, { ...revision, startSha: "d".repeat(40) })).toBe(false);
  });

  it("keeps a failed interruption distinct from a confirmed stop", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response("{}", { status: 409 }));
    vi.stubGlobal("fetch", fetch);
    await expect(cancelPrivateQuestion("view", "active")).rejects.toMatchObject({ status: 409 });
    expect(fetch).toHaveBeenCalledWith("/api/review-views/view/questions/active/cancel",
      expect.objectContaining({ credentials: "same-origin", method: "POST", body: "{}" }));
  });

  it("resubmits just file IDs and exact anchors with an explicit parent, never local text or paths", async () => {
    const fetch = vi.fn(async () => Response.json({ id: "sent" }, { status: 202 }));
    vi.stubGlobal("fetch", fetch);
    const revision = questionRevision(response(true))!;
    const ref = { ...revision, fileId: "f2", label: "local-only.ts" };
    const anchor = { hunkId: "f1.h1", side: "old" as const, line: 7 };
    const line = { ...revision, fileId: "f1", label: "old.ts", anchor, excerpt: "private local fragment" };
    const context = { revision, replyToQuestionId: "parent" };
    await postPrivateQuestion("view", [ref], "File?", "first", context);
    await postPrivateQuestion("view", [ref, line], "Both?", "second", context);
    const requests = (fetch.mock.calls as unknown as [string, RequestInit][]).map(([, init]) => JSON.parse(String(init.body)));
    expect(requests).toEqual([
      { ...revision, scope: "review", fileIds: ["f2"], question: "File?", requestId: "first", replyToQuestionId: "parent" },
      { ...revision, fileIds: ["f2"], fileId: "f1", anchor, question: "Both?", requestId: "second", replyToQuestionId: "parent" },
    ]);
    await expect(postPrivateQuestion("view", [ref, { ...line, viewTaskId: "stale" }], "Both?", "third", context))
      .rejects.toThrow("不在同一审查版本");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("recovers cancelled file references only as a complete set on the original commit", () => {
    const revision = questionRevision(response(true))!;
    const file = { fileId: "f1", oldPath: "old.ts", newPath: "new.ts", hunks: [hunk] } as DiffFile;
    const files = new Map([[file.fileId, file]]);
    const row = { id: "stopped", question: "Why?", status: "CANCELLED" as const, answer: null,
      scope: "review" as const, position: diff, fileIds: ["f1"] };
    expect(recoverQuestionSelections(row, revision, files)).toEqual([questionFileReference(file, revision)]);
    expect(recoverQuestionSelections({ ...row, fileIds: ["f1", "missing"] }, revision, files)).toBeUndefined();
    expect(recoverQuestionSelections(row, { ...revision, headSha: "d".repeat(40) }, files)).toBeUndefined();
  });

  it("rejects excess or unsupported images before attempting a read", async () => {
    const image = { type: "image/png", size: 1024 * 1024 } as File;
    await expect(pastePrivateImages([], [image, image, image])).rejects.toThrow("2 MiB");
    await expect(pastePrivateImages([], [{ ...image, type: "image/svg+xml" }])).rejects.toThrow("PNG");
  });

  it("loads the account-scoped history without browser caching", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, questions: [] })));
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();
    await expect(listPrivateQuestions("view", controller.signal)).resolves.toEqual({ questions: [], canAskReview: false });
    expect(fetch).toHaveBeenCalledWith("/api/review-views/view/questions", {
      credentials: "same-origin", cache: "no-store", signal: controller.signal,
    });
  });
});
