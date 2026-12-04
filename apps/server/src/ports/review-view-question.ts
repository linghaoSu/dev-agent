import type { GitLabDiscussionPosition } from "@ci-agent/gitlab";
import type { AxExecutionIdentity, MergeRequestRef, ProjectRef, ReviewViewCommentAnchor } from "@ci-agent/shared";

export interface ReviewViewAskSelection {
  viewId: string;
  viewTaskId: string;
  projectId: number;
  iid: number;
  generation: number;
  fileId: string;
  anchor: ReviewViewCommentAnchor;
  position: GitLabDiscussionPosition;
}

/** Obtained from the already authorized view and the viewer's current GitLab MR. */
export interface PrivateQuestionRoute {
  project: ProjectRef;
  mergeRequest: MergeRequestRef;
}

export type PrivateQuestionExecution = Pick<AxExecutionIdentity, "executionId" | "requestHash" | "task">;

export interface PrivateReviewQuestionTask {
  load(taskId: string, runOwner: string): Promise<{
    questionId: string;
    gitlabUserId: number;
    question: string;
    selection: ReviewViewAskSelection;
    stagedExecution: PrivateQuestionExecution | null;
  } | undefined>;
  stage(taskId: string, runOwner: string, execution: PrivateQuestionExecution, answer: string): Promise<boolean>;
  settle(taskId: string, runOwner: string, execution: PrivateQuestionExecution): Promise<boolean>;
  fail(taskId: string, runOwner: string, outcome: { beforeDispatch: true } | { execution: PrivateQuestionExecution }): Promise<boolean>;
}
