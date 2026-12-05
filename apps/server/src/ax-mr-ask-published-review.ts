import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isGitLabNotFoundError, type GitLabClient, type GitLabMergeRequestDiscussion, type GitLabMergeRequestNote } from "@ci-agent/gitlab";
import type { Task } from "@ci-agent/shared";
import { axPublicMrQuestionFromTask, isReportedAxPublicAnswer } from "./ax-public-mr-question.ts";
import { PUBLIC_ANSWER_EVIDENCE_MAX_BYTES } from "./review-question-prompt.ts";
import { providerResolvedFromTask } from "./provider-config.ts";
import { zeroFindingsStatusMarker } from "./reporter.ts";
import { outputFilterResultOf } from "./review-task-payload.ts";
import type { TaskStore } from "./store.ts";
import { REVIEW_TRIGGERS } from "./trigger-traits.ts";

type PublishedReviewReader = Pick<GitLabClient, "getCurrentUser" | "getMergeRequest" | "getMergeRequestDiscussion">
  & Partial<Pick<GitLabClient, "getMergeRequestNote">>;
type PublishedReviewStore = Pick<TaskStore, "getTask" | "getLatestReviewView">;

export function emptyPublishedReviewNoteId(review: Task): string | undefined {
  return review.status === "COMPLETED" && review.publishedReviewDiscussions?.length === 0 &&
    review.statusNoteId && /^[1-9][0-9]*$/.test(review.statusNoteId) ? review.statusNoteId : undefined;
}

type PublicReviewNoteScope = { projectId: number; iid: number; mrId: number; botId: number };

function isPublishedNote(note: GitLabMergeRequestNote | undefined, noteId: string,
  { projectId, iid, mrId, botId }: PublicReviewNoteScope): note is GitLabMergeRequestNote & { body: string } {
  return note !== undefined && String(note.id) === noteId && note.project_id === projectId &&
    note.noteable_id === mrId && note.noteable_iid === iid && note.noteable_type === "MergeRequest" &&
    note.author?.id === botId && note.system === false && note.internal !== true && note.confidential !== true &&
    (note.internal === false || note.confidential === false) && typeof note.body === "string";
}

export function isVerifiedEmptyReviewNote(note: GitLabMergeRequestNote | undefined, source: Task,
  scope: PublicReviewNoteScope): boolean {
  const noteId = emptyPublishedReviewNoteId(source);
  if (!noteId || !isPublishedNote(note, noteId, scope)) return false;
  const lines = note.body.split("\n");
  return lines[0] === `<!-- ci-agent:comment-kind=status trigger=${source.trigger} -->` &&
    lines[1] === zeroFindingsStatusMarker(source);
}

export interface AxPublishedReviewEvidence {
  text: string;
  fingerprint: string;
  previousAnswer?: string;
}

export function isReportedCodexReview(task: Task | undefined, scope: {
  projectId: number; iid: number; generation: number; headSha: string;
}): task is Task {
  return task !== undefined && task.project.id === scope.projectId && task.mergeRequest?.iid === scope.iid &&
    task.agent === "codex" && REVIEW_TRIGGERS.has(task.trigger) &&
    (task.status === "COMPLETED" || task.status === "COMPLETED_WITH_POLICY_VIOLATION") &&
    task.generation === scope.generation && task.headSha === scope.headSha && task.reportStatus === "REPORTED" &&
    task.reportableGeneration === scope.generation && task.reportableHeadSha === scope.headSha;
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
  const scope = { projectId, iid, generation, headSha };
  const fallbackView = input.reviewTaskId ? undefined : await readView();
  const reportTaskId = input.reviewTaskId ?? fallbackView?.reviewTaskId;
  if (!reportTaskId) return;
  const source = await store.getTask(reportTaskId);
  if (!isReportedCodexReview(source, scope) || source.id !== reportTaskId ||
      (task.triggerActor && source.triggerActor?.gitlabUserId !== task.triggerActor.gitlabUserId)) return;
  const view = source.publishedReviewDiscussions === undefined ? fallbackView ?? await readView() : undefined;
  const discussions = source.publishedReviewDiscussions ?? (view?.reviewTaskId === source.id ? view.findingDiscussions : undefined);
  const emptyNoteId = input.reviewTaskId ? emptyPublishedReviewNoteId(source) : undefined;
  const canReadEmptyReview = emptyNoteId && gitlab.getMergeRequestNote;
  if (!discussions?.length && !canReadEmptyReview) return;

  const deadline = AbortSignal.timeout(30_000);
  const signal = input.signal ? AbortSignal.any([deadline, input.signal]) : deadline;
  const bot = await gitlab.getCurrentUser(signal);
  if (!bot.id || bot.username?.toLowerCase() !== input.botUsername.toLowerCase()) return;
  const mr = await gitlab.getMergeRequest(projectId, iid, signal);
  if (!mr.id || (mr.target_project_id ?? mr.project_id) !== projectId || mr.iid !== iid ||
      mr.state !== "opened" || mr.sha !== headSha) return;

  const noteScope = { projectId, iid, mrId: mr.id, botId: bot.id };
  const question = axPublicMrQuestionFromTask(task);
  let previousAnswer: string | undefined;
  let previousAnswerHash: string | undefined;
  if (question?.previousAnswerTaskId) {
    const previous = await store.getTask(question.previousAnswerTaskId);
    if (!isReportedAxPublicAnswer(previous, scope, question) || !gitlab.getMergeRequestNote) return;
    const note = await gitlab.getMergeRequestNote(projectId, iid, previous.statusNoteId, {
      signal, maxBytes: 512 * 1024,
    }).catch(error => {
      if (isGitLabNotFoundError(error)) return undefined;
      throw error;
    });
    if (!isPublishedNote(note, previous.statusNoteId, noteScope) || !note.body.trim()) return;
    previousAnswer = JSON.stringify({
      question: input.redact(previous.command.message), answer: input.redact(note.body), noteId: previous.statusNoteId,
    });
    if (Buffer.byteLength(previousAnswer) > PUBLIC_ANSWER_EVIDENCE_MAX_BYTES) return;
    previousAnswerHash = createHash("sha256").update(JSON.stringify({
      taskId: previous.id, noteId: previous.statusNoteId, question: previous.command.message, answer: note.body,
    })).digest("hex");
  }

  let verifiedEmptyNote = false;
  if (emptyNoteId && gitlab.getMergeRequestNote) {
    const note = await gitlab.getMergeRequestNote(projectId, iid, emptyNoteId, { signal, maxBytes: 512 * 1024 }).catch(error => {
      if (isGitLabNotFoundError(error)) return undefined;
      throw error;
    });
    if (!isVerifiedEmptyReviewNote(note, source, noteScope)) return;
    verifiedEmptyNote = true;
  }

  const notes: Array<{ noteId: string; body: string }> = [];
  const contents: Array<{ discussionId: string; noteId: string; bodyHash: string }> = [];
  let bytes = 0;
  const filtered = (review: Task | undefined) => (outputFilterResultOf(review?.payload)?.filteredFindings ?? []).map(finding => finding.index);
  const filteredIndexes = filtered(source);
  for (const { discussionId, noteUrl } of (discussions ?? []).filter(finding => !filteredIndexes.includes(finding.findingIndex)).slice(0, 8)) {
    const noteId = /#note_([1-9][0-9]*)$/.exec(noteUrl)?.[1];
    if (!noteId || !/^[a-zA-Z0-9_-]{1,128}$/.test(discussionId) || notes.some(note => note.noteId === noteId)) continue;
    signal.throwIfAborted();
    const discussion: GitLabMergeRequestDiscussion | undefined = await gitlab.getMergeRequestDiscussion(projectId, iid, discussionId, signal).catch(error => {
      if (isGitLabNotFoundError(error)) return undefined;
      throw error;
    });
    const note: GitLabMergeRequestNote | undefined = discussion?.notes?.[0];
    if (discussion?.id !== discussionId || !isPublishedNote(note, noteId, noteScope)) continue;
    const body = input.redact(note.body).trim();
    const size = Buffer.byteLength(JSON.stringify({ noteId, body })) + 1;
    if (!body || size > 16 * 1024 || bytes + size > 64 * 1024) continue;
    notes.push({ noteId, body });
    contents.push({ discussionId, noteId, bodyHash: createHash("sha256").update(note.body).digest("hex") });
    bytes += size;
  }
  const [readBack, currentSource, currentMr] = await Promise.all([
    view && readView(),
    store.getTask(reportTaskId),
    gitlab.getMergeRequest(projectId, iid, signal),
  ]);
  signal.throwIfAborted();
  if ((!notes.length && !verifiedEmptyNote) || (view && (readBack?.id !== view.id || readBack?.reviewTaskId !== reportTaskId ||
      !isDeepStrictEqual(readBack?.findingDiscussions, discussions))) ||
      !isReportedCodexReview(currentSource, scope) || currentSource.id !== reportTaskId ||
      !isDeepStrictEqual(currentSource.publishedReviewDiscussions, source.publishedReviewDiscussions) ||
      (verifiedEmptyNote && emptyPublishedReviewNoteId(currentSource) !== emptyNoteId) ||
      !isDeepStrictEqual(sourceIdentity(currentSource), sourceIdentity(source)) ||
      !isDeepStrictEqual(filtered(currentSource), filteredIndexes) || currentMr.id !== mr.id || currentMr.sha !== headSha || currentMr.state !== "opened" ||
      (currentMr.target_project_id ?? currentMr.project_id) !== projectId || currentMr.iid !== iid) return;
  return {
    text: notes.length ? JSON.stringify({ projectId, iid, generation, headSha, reportTaskId, notes }) + "\n" : "",
    previousAnswer,
    fingerprint: createHash("sha256").update(JSON.stringify({
      projectId, iid, generation, headSha, reviewTaskId: reportTaskId, viewId: view?.id,
      source: sourceIdentity(source), filteredIndexes, contents,
      ...(verifiedEmptyNote ? { emptyNoteId } : {}),
      ...(previousAnswerHash ? { previousAnswerHash } : {}),
    })).digest("hex"),
  };

  function sourceIdentity(review: Task) {
    const provider = providerResolvedFromTask(review);
    return {
      actor: review.triggerActor?.gitlabUserId, credential: provider?.credentialId,
      route: provider?.actual, method: provider?.nativeMethod,
    };
  }

  async function readView() {
    const found = await store.getLatestReviewView(scope.projectId, scope.iid, scope.generation);
    return found?.projectId === projectId && found.mergeRequestIid === iid && found.generation === generation &&
      found.headSha === headSha ? found : undefined;
  }
}
