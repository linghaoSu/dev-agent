import type { ReviewQuestionImage } from "../review-question-images.ts";
import type { ProjectCapacity } from "../project-capacity.ts";
import type { GitLabDiscussionPosition } from "@ci-agent/gitlab";
import type { DiffHunk, MergeRequestRef, ProjectRef, PromptLanguage, ReviewViewCommentAnchor } from "@ci-agent/shared";

export interface ReviewViewFragment {
  fileId: string;
  anchor: ReviewViewCommentAnchor;
  position: GitLabDiscussionPosition;
  /** UTF-16, one-based, inclusive. Omit both to select whole lines. */
  startColumn?: number;
  endColumn?: number;
  contentHash: string;
}

export type ReviewViewAskSelection = {
  replyToQuestionId?: string;
  /** Immutable creation choice for request deduplication. Live visibility belongs to the conversation. */
  shareOnCreate?: true;
  imageHashes?: string[];
  /** Resolved in the authorized snapshot. No file contents are stored with the question. */
  fileReferences?: Array<{ fileId: string; oldPath: string; newPath: string;
    hunk?: Pick<DiffHunk, "hunkId" | "oldStart" | "oldLines" | "newStart" | "newLines"> }>;
  viewId: string;
  viewTaskId: string;
  projectId: number;
  iid: number;
  generation: number;
} & ({
  scope?: "selection";
  review?: { title: string; summary: string };
  /** With fragments, the legacy locator mirrors the first one for older history readers. */
  selections?: ReviewViewFragment[];
  fileId: string;
  anchor: ReviewViewCommentAnchor;
  position: GitLabDiscussionPosition;
} | {
  scope: "review";
  review: { title: string; summary: string };
  position: Pick<GitLabDiscussionPosition, "baseSha" | "headSha" | "startSha">;
  selections?: never;
  fileId?: never;
  anchor?: never;
});

/** Obtained from the already authorized view and the viewer's current GitLab MR. */
export interface PrivateQuestionRoute {
  project: ProjectRef;
  mergeRequest: MergeRequestRef;
}

export interface DockerPrivateQuestionLaunch {
  credentialId: string;
  credentialBindingId?: string;
  credentialOwnerGitlabUserId?: number;
  model: string;
  oauth?: true;
  promptLanguage?: PromptLanguage;
}

/** A dispatcher reads this before claiming and reauthorizing the owner. */
export interface DockerPrivateQuestionAdmission extends DockerPrivateQuestionLaunch {
  taskId: string;
  questionId: string;
  gitlabUserId: number;
  selection: ReviewViewAskSelection;
}

export type ExecuteSubstratePrivateQuestion = (input: {
  taskId: string;
  runId: string;
  targetSha: string;
  signal: AbortSignal;
  assertLive(): Promise<void>;
  settle(): Promise<boolean>;
}) => Promise<void>;

export type DispatchDockerPrivateQuestion = DispatchPrivateQuestion;
export type DispatchPrivateQuestion = (task: {
  projectCapacity?: ProjectCapacity;
  targetSha?: string;
  taskId: string;
  runOwner: string;
  expiredRunOwner?: string;
  claimUntil: Date;
  signal?: AbortSignal;
  watchClaim?: () => () => Promise<void>;
}) => Promise<"completed" | "failed" | "retained" | "deferred" | undefined>;

export type PrivateQuestionExecution = {
  executionId: string;
  requestHash: string;
  task: { atespace: string; name: string };
};

export interface PrivateReviewQuestionPromptInput {
  history?: string;
  images?: ReviewQuestionImage[];
  question: string;
  projectPromptSnapshot?: string | null;
  promptLanguageSnapshot?: PromptLanguage | null;
}

export interface PrivateReviewQuestionTask {
  load(taskId: string, runOwner: string): Promise<(PrivateReviewQuestionPromptInput & {
    questionId: string;
    gitlabUserId: number;
    selection: ReviewViewAskSelection;
    stagedExecution: PrivateQuestionExecution | null;
  }) | undefined>;
  stage(taskId: string, runOwner: string, execution: PrivateQuestionExecution, answer: string): Promise<boolean>;
  settle(taskId: string, runOwner: string, execution: PrivateQuestionExecution): Promise<boolean>;
  fail(taskId: string, runOwner: string, outcome: { beforeDispatch: true } | { execution: PrivateQuestionExecution }): Promise<boolean>;
}
