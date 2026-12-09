import { describe, expect, it, vi } from "vitest";

import type { GitLabMergeRequestDetails, GitLabMergeRequestDiscussion, GitLabMergeRequestNote } from "../packages/gitlab/src/client.ts";
import type { Task } from "../packages/shared/src/types.ts";
import { loadAxMrAskPublishedReview } from "../apps/server/src/runtime/ax/review/ax-mr-ask-published-review.ts";
import { prepareAxTaskFiles } from "../apps/server/src/runtime/ax/execution/task-files.ts";
import type { AppConfig } from "../apps/server/src/config.ts";
import type { ReviewViewRecord } from "../apps/server/src/store.ts";

const headSha = "a".repeat(40);
const task = {
  id: "ask", agent: "codex", trigger: "SESSION_ASK", project: { id: 1001 }, mergeRequest: { iid: 743 }, headSha, generation: 2,
} as Task;
const report: Task = {
  ...task, id: "review", trigger: "SLASH_REVIEW", status: "COMPLETED", reportStatus: "REPORTED",
  reportableHeadSha: headSha, reportableGeneration: 2, payload: {
    profileOutputFilter: { checked: 2, filteredFindings: [{ index: 1, body: "private filtered objection" }] },
    axNativeResult: { rolloutSummary: "unpublished Codex material" },
  },
};
const view = {
  id: "view", reviewTaskId: report.id, projectId: 1001, mergeRequestIid: 743, generation: 2, headSha,
  findingDiscussions: [
    { findingIndex: 0, discussionId: "published", noteUrl: "/merge_requests/743#note_30" },
    { findingIndex: 1, discussionId: "filtered-stale-receipt", noteUrl: "/merge_requests/743#note_99" },
    { findingIndex: 2, discussionId: "internal", noteUrl: "/merge_requests/743#note_32" },
    { findingIndex: 3, discussionId: "replaced", noteUrl: "/merge_requests/743#note_33" },
    { findingIndex: 4, discussionId: "other-mr", noteUrl: "/merge_requests/743#note_34" },
  ],
} as ReviewViewRecord;
const mr: GitLabMergeRequestDetails = { iid: 743, id: 126283, project_id: 1001, state: "opened", sha: headSha };
const visible: GitLabMergeRequestNote = {
  id: 30, body: "published finding", author: { id: 1126 }, system: false, internal: false, confidential: false,
  project_id: 1001, noteable_id: 126283, noteable_type: "MergeRequest", noteable_iid: 743,
};

function fixture() {
  const data: Record<string, GitLabMergeRequestDiscussion> = {
    published: { id: "published", notes: [visible, { ...visible, id: 31, body: "extra discussion reply" }] },
    internal: { id: "internal", notes: [{ ...visible, id: 32, internal: true, body: "internal note" }] },
    replaced: { id: "another-thread", notes: [{ ...visible, id: 33, body: "misrouted note" }] },
    "other-mr": { id: "other-mr", notes: [{ ...visible, id: 34, noteable_iid: 742, body: "wrong MR" }] },
  };
  return {
    task, botUsername: "ci-bot", redact: (value: string) => value,
    store: { getLatestReviewView: vi.fn(async () => view), getTask: vi.fn(async () => report) },
    gitlab: {
      getCurrentUser: vi.fn(async (_signal?: AbortSignal) => ({ id: 1126, username: "ci-bot" })),
      getMergeRequest: vi.fn(async () => mr),
      getMergeRequestDiscussion: vi.fn(async (_project: number, _iid: number, id: string) => data[id]!),
    },
  };
}

describe("public AX MR ask review context", () => {
  it("transfers only the exact published note, never filtered findings, private history or unrelated replies", async () => {
    const f = fixture();
    const publishedReview = (await loadAxMrAskPublishedReview(f))?.text;
    expect(JSON.parse(publishedReview!)).toEqual({
      projectId: 1001, iid: 743, generation: 2, headSha, reportTaskId: "review", notes: [{ noteId: "30", body: "published finding" }],
    });
    expect(f.gitlab.getMergeRequestDiscussion.mock.calls.map(([project, iid, id]) => [project, iid, id])).toEqual([
      [1001, 743, "published"], [1001, 743, "internal"], [1001, 743, "replaced"], [1001, 743, "other-mr"],
    ]);
    const files = await prepareAxTaskFiles({ taskId: "ask", config: {} as AppConfig,
      executionRoot: "/workspace/.ci-agent-runtime", executionId: "ask-1", skills: [], publishedReview });
    expect(files.privateFiles).toEqual([{ path: "mr-ask/published-review.json", content: publishedReview }]);
  });

  it("checks author identity, note visibility, deletion and original view ownership before supplying evidence", async () => {
    const f = fixture();
    f.gitlab.getMergeRequestDiscussion.mockResolvedValueOnce({ id: "published", notes: [{ ...visible, author: { id: 1127 } }] });
    expect(await loadAxMrAskPublishedReview(f)).toBeUndefined();
    f.gitlab.getMergeRequestDiscussion.mockResolvedValueOnce({ id: "published", notes: [{ ...visible, internal: undefined, confidential: undefined }] });
    expect(await loadAxMrAskPublishedReview(f)).toBeUndefined();
    f.gitlab.getMergeRequestDiscussion.mockRejectedValueOnce(new Error("GitLab request failed 404"));
    expect(await loadAxMrAskPublishedReview(f)).toBeUndefined();
    f.store.getLatestReviewView.mockResolvedValueOnce(view).mockResolvedValueOnce({ ...view, reviewTaskId: "replacement-review" });
    expect(await loadAxMrAskPublishedReview(f)).toBeUndefined();
  });

  it("binds exact published content even when redaction would produce the same prompt", async () => {
    const f = { ...fixture(), redact: () => "redacted" };
    const original = await loadAxMrAskPublishedReview(f);
    expect(original?.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    f.gitlab.getMergeRequestDiscussion.mockResolvedValueOnce({ id: "published", notes: [{ ...visible, body: "edited content" }] });
    const edited = await loadAxMrAskPublishedReview(f);
    expect(edited?.text).toBe(original?.text);
    expect(edited?.fingerprint).not.toBe(original?.fingerprint);
  });

  it("loads a pinned review's own discussion references independently of the shared view", async () => {
    const f = fixture();
    const source = { ...report, publishedReviewDiscussions: [view.findingDiscussions![0]!] };
    f.store.getTask.mockResolvedValue(source);
    f.store.getLatestReviewView.mockResolvedValue({ ...view, reviewTaskId: "another-reviewer" });
    expect((await loadAxMrAskPublishedReview({ ...f, reviewTaskId: source.id }))?.text).toContain("published finding");
    expect(f.store.getLatestReviewView).not.toHaveBeenCalled();
    expect(f.gitlab.getMergeRequestDiscussion).toHaveBeenCalledOnce();
  });

  it("rechecks the original gateway review attribution before returning pinned public evidence", async () => {
    const f = fixture();
    const actor = { gitlabUserId: 9, username: "fixture" };
    const providerResolved = { actual: "custom", gateway: "codex-native-oauth", credentialId: "owner-oauth" };
    const source = { ...report, triggerActor: actor, payload: { providerResolved },
      publishedReviewDiscussions: [view.findingDiscussions![0]!] };
    const input = { ...f, reviewTaskId: source.id, task: {
      ...task, triggerActor: actor, command: { kind: "ask" as const, message: "What changed?" },
      payload: { axPublicMrQuestion: { reviewTaskId: source.id, credentialId: "owner-oauth", gitlabUserId: 9, noteId: 292 } },
    } };
    f.store.getTask.mockResolvedValue(source);
    expect((await loadAxMrAskPublishedReview(input))?.text).toContain("published finding");

    const otherCredential = { ...source, payload: { providerResolved: { ...providerResolved, credentialId: "other-oauth" } } };
    f.store.getTask.mockResolvedValueOnce(otherCredential);
    expect(await loadAxMrAskPublishedReview(input)).toBeUndefined();

    const changedGateway = { ...source, payload: { providerResolved: { ...providerResolved, actual: "default", gateway: undefined, nativeMethod: "oauth" } } };
    f.store.getTask.mockResolvedValueOnce(source).mockResolvedValueOnce(changedGateway);
    expect(await loadAxMrAskPublishedReview(input)).toBeUndefined();
  });

  it("uses only the diff after verifying an original public zero-findings receipt", async () => {
    const f = fixture();
    const source = { ...report, statusNoteId: "30", publishedReviewDiscussions: [] };
    const note = { ...visible, body: [
      "<!-- ci-agent:comment-kind=status trigger=SLASH_REVIEW -->",
      `<!-- ci-agent:review-result=empty task=review head=${headSha} -->`,
      "- 状态: `COMPLETED`",
      `- 提交 SHA: \`${headSha}\``,
      "- 完整任务记录: https://agent.example/?task=review",
      "#### 审查结果",
      "无明显问题，审查通过。",
    ].join("\n") };
    const getMergeRequestNote = vi.fn(async () => note);
    f.store.getTask.mockResolvedValue(source);
    const input = { ...f, reviewTaskId: source.id, gitlab: { ...f.gitlab, getMergeRequestNote } };

    const result = await loadAxMrAskPublishedReview(input);
    expect(result).toEqual({ text: "", fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(f.gitlab.getMergeRequestDiscussion).not.toHaveBeenCalled();
    expect(f.store.getLatestReviewView).not.toHaveBeenCalled();
    getMergeRequestNote.mockResolvedValueOnce({ ...note, body: note.body + "\nEdited" });
    expect((await loadAxMrAskPublishedReview(input))?.fingerprint).toBe(result?.fingerprint);
    const [header, marker, ...body] = note.body.split("\n");
    getMergeRequestNote.mockResolvedValueOnce({ ...note, body: [header, ...body, marker].join("\n") });
    expect(await loadAxMrAskPublishedReview(input)).toBeUndefined();
    getMergeRequestNote.mockResolvedValueOnce({ ...note, internal: true });
    expect(await loadAxMrAskPublishedReview(input)).toBeUndefined();
    getMergeRequestNote.mockResolvedValueOnce({ ...note, body: note.body.replace(headSha, "c".repeat(40)) });
    expect(await loadAxMrAskPublishedReview(input)).toBeUndefined();
  });

  it("propagates cancellation while the GitLab bot identity body is pending", async () => {
    const f = fixture();
    const controller = new AbortController();
    const reason = new Error("task canceled while reading bot identity");
    f.gitlab.getCurrentUser.mockImplementationOnce(signal => new Promise((_, reject) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
      controller.abort(reason);
    }));
    await expect(loadAxMrAskPublishedReview({ ...f, signal: controller.signal })).rejects.toBe(reason);
    expect(f.gitlab.getMergeRequest).not.toHaveBeenCalled();
  });

  it("does not infer a zero-findings receipt from an empty legacy view", async () => {
    const f = fixture();
    f.store.getLatestReviewView.mockResolvedValueOnce({ ...view, findingDiscussions: [] });
    expect(await loadAxMrAskPublishedReview(f)).toBeUndefined();
    expect(f.gitlab.getCurrentUser).not.toHaveBeenCalled();
  });
});
