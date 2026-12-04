import type { GitLabDiscussionPosition } from "@ci-agent/gitlab";
import type { ReviewViewCommentAnchor } from "@ci-agent/shared";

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
