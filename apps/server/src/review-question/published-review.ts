import type { GitLabMergeRequestNote } from "@ci-agent/gitlab";
import type { Task } from "@ci-agent/shared";
import { providerResolvedFromTask } from "../provider-config.ts";
import { zeroFindingsStatusMarker } from "../reporter.ts";
import { REVIEW_TRIGGERS } from "../trigger-traits.ts";

export function publishedReviewOAuthCredentialId(review: Pick<Task, "payload">): string | undefined {
  const provider = providerResolvedFromTask(review);
  if ((provider?.actual === "default" && provider.nativeMethod === "oauth") ||
      (provider?.actual === "custom" && provider.gateway === "codex-native-oauth")) return provider.credentialId;
}

export function emptyPublishedReviewNoteId(review: Task): string | undefined {
  return review.status === "COMPLETED" && review.publishedReviewDiscussions?.length === 0 &&
    review.statusNoteId && /^[1-9][0-9]*$/.test(review.statusNoteId) ? review.statusNoteId : undefined;
}

type PublicReviewNoteScope = { projectId: number; iid: number; mrId: number; botId: number };

export function isPublishedNote(note: GitLabMergeRequestNote | undefined, noteId: string,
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

export function isReportedCodexReview(task: Task | undefined, scope: {
  projectId: number; iid: number; generation: number; headSha: string;
}): task is Task {
  return task !== undefined && task.project.id === scope.projectId && task.mergeRequest?.iid === scope.iid &&
    task.agent === "codex" && REVIEW_TRIGGERS.has(task.trigger) &&
    (task.status === "COMPLETED" || task.status === "COMPLETED_WITH_POLICY_VIOLATION") &&
    task.generation === scope.generation && task.headSha === scope.headSha && task.reportStatus === "REPORTED" &&
    task.reportableGeneration === scope.generation && task.reportableHeadSha === scope.headSha;
}
