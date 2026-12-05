import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isGitLabNotFoundError, type GitLabClient, type GitLabMergeRequestDiscussion, type GitLabMergeRequestNote } from "@ci-agent/gitlab";
import type { Task } from "@ci-agent/shared";
import { providerResolvedFromTask } from "./provider-config.ts";
import { outputFilterResultOf } from "./review-task-payload.ts";
import type { TaskStore } from "./store.ts";
import { REVIEW_TRIGGERS } from "./trigger-traits.ts";

type PublishedReviewReader = Pick<GitLabClient, "getCurrentUser" | "getMergeRequest" | "getMergeRequestDiscussion">;
type PublishedReviewStore = Pick<TaskStore, "getTask" | "getLatestReviewView">;

export interface AxPublishedReviewEvidence {
  text: string;
  fingerprint: string;
}

export async function loadAxMrAskPublishedReview(input: {
  task: Task;
  store: PublishedReviewStore;
  gitlab: PublishedReviewReader;
  botUsername: string;
  reviewTaskId?: string;
  signal?: AbortSignal;
  redact: (value: string) => string;
}): Promise<AxPublishedReviewEvidence | undefined> {
  const { task, store, gitlab } = input;
  const projectId = task.project.id;
  const iid = task.mergeRequest?.iid;
  const { generation, headSha } = task;
  if (task.trigger !== "SESSION_ASK" || task.agent !== "codex" || !iid || !generation ||
      !headSha || !/^[a-f0-9]{40}$/.test(headSha)) return;
  input.signal?.throwIfAborted();
  const view = await store.getLatestReviewView(projectId, iid, generation);
  if (!view || view.projectId !== projectId || view.mergeRequestIid !== iid || view.generation !== generation ||
      view.headSha !== headSha || !view.findingDiscussions?.length) return;
  const reportTaskId = view.reviewTaskId;
  if (input.reviewTaskId !== undefined && reportTaskId !== input.reviewTaskId) return;
  const source = await store.getTask(reportTaskId);
  if (!stillReported(source)) return;

  const deadline = AbortSignal.timeout(30_000);
  const signal = input.signal ? AbortSignal.any([deadline, input.signal]) : deadline;
  const bot = await gitlab.getCurrentUser(signal);
  if (!bot.id || bot.username?.toLowerCase() !== input.botUsername.toLowerCase()) return;
  const mr = await gitlab.getMergeRequest(projectId, iid, signal);
  if (!mr.id || (mr.target_project_id ?? mr.project_id) !== projectId || mr.iid !== iid ||
      mr.state !== "opened" || mr.sha !== headSha) return;

  const notes: Array<{ noteId: string; body: string }> = [];
  const contents: Array<{ discussionId: string; noteId: string; bodyHash: string }> = [];
  let bytes = 0;
  const filtered = (review: Task | undefined) => (outputFilterResultOf(review?.payload)?.filteredFindings ?? []).map(finding => finding.index);
  const filteredIndexes = filtered(source);
  for (const { discussionId, noteUrl } of view.findingDiscussions.filter(finding => !filteredIndexes.includes(finding.findingIndex)).slice(0, 8)) {
    const noteId = /#note_([1-9][0-9]*)$/.exec(noteUrl)?.[1];
    if (!noteId || !/^[a-zA-Z0-9_-]{1,128}$/.test(discussionId) || notes.some(note => note.noteId === noteId)) continue;
    signal.throwIfAborted();
    const discussion: GitLabMergeRequestDiscussion | undefined = await gitlab.getMergeRequestDiscussion(projectId, iid, discussionId, signal).catch(error => {
      if (isGitLabNotFoundError(error)) return undefined;
      throw error;
    });
    const note: GitLabMergeRequestNote | undefined = discussion?.notes?.[0];
    if (discussion?.id !== discussionId || !note || String(note.id) !== noteId || note.project_id !== projectId ||
        note.noteable_id !== mr.id || note.noteable_iid !== iid || note.noteable_type !== "MergeRequest" ||
        note.author?.id !== bot.id || note.system !== false || note.internal === true || note.confidential === true ||
        (note.internal !== false && note.confidential !== false) || typeof note.body !== "string") continue;
    const body = input.redact(note.body).trim();
    const size = Buffer.byteLength(JSON.stringify({ noteId, body })) + 1;
    if (!body || size > 16 * 1024 || bytes + size > 64 * 1024) continue;
    notes.push({ noteId, body });
    contents.push({ discussionId, noteId, bodyHash: createHash("sha256").update(note.body).digest("hex") });
    bytes += size;
  }
  const [readBack, currentSource, currentMr] = await Promise.all([
    store.getLatestReviewView(projectId, iid, generation),
    store.getTask(reportTaskId),
    gitlab.getMergeRequest(projectId, iid, signal),
  ]);
  signal.throwIfAborted();
  if (!notes.length || !readBack || readBack.id !== view.id || readBack.reviewTaskId !== reportTaskId ||
      readBack.projectId !== projectId || readBack.mergeRequestIid !== iid || readBack.generation !== generation ||
      readBack.headSha !== headSha || !isDeepStrictEqual(readBack.findingDiscussions, view.findingDiscussions) ||
      !stillReported(currentSource) || !isDeepStrictEqual(sourceIdentity(currentSource), sourceIdentity(source)) ||
      !isDeepStrictEqual(filtered(currentSource), filteredIndexes) || currentMr.id !== mr.id || currentMr.sha !== headSha || currentMr.state !== "opened" ||
      (currentMr.target_project_id ?? currentMr.project_id) !== projectId || currentMr.iid !== iid) return;
  return {
    text: JSON.stringify({ projectId, iid, generation, headSha, reportTaskId, notes }) + "\n",
    fingerprint: createHash("sha256").update(JSON.stringify({
      projectId, iid, generation, headSha, reviewTaskId: reportTaskId, viewId: view.id,
      source: sourceIdentity(source), filteredIndexes, contents,
    })).digest("hex"),
  };

  function sourceIdentity(review: Task) {
    const provider = providerResolvedFromTask(review);
    return {
      actor: review.triggerActor?.gitlabUserId, credential: provider?.credentialId,
      route: provider?.actual, method: provider?.nativeMethod,
    };
  }

  function stillReported(review: Task | undefined): review is Task {
    return review !== undefined && review.id === reportTaskId && review.project.id === projectId && review.mergeRequest?.iid === iid &&
      review.agent === "codex" && REVIEW_TRIGGERS.has(review.trigger) &&
      (review.status === "COMPLETED" || review.status === "COMPLETED_WITH_POLICY_VIOLATION") &&
      review.generation === generation && review.headSha === headSha && review.reportStatus === "REPORTED" &&
      review.reportableGeneration === generation && review.reportableHeadSha === headSha;
  }
}
