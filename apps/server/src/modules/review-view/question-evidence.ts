import type { Task } from "@ci-agent/shared";

import { loadAxMrAskContext, type GitLabAskReader } from "../../ax-mr-ask-context.ts";
import { hasReadScope, type AuthenticatedGitLabUser, type GitLabUserAuth } from "../../http/gitlab-user-auth.ts";
import { REPORTER_ACCESS } from "../../http/route-access.ts";
import type { GitLabAccessPort } from "../../ports/gitlab-access.ts";
import type { PrivateReviewQuestionTask } from "../../ports/review-view-question.ts";

interface Dependencies {
  questions: Pick<PrivateReviewQuestionTask, "load">;
  userAuth: Pick<GitLabUserAuth, "authenticateUserId">;
  gitlabForUser: (user: AuthenticatedGitLabUser) => GitLabAskReader;
  projectAccess: GitLabAccessPort["projectAccess"];
}

/** Reloads access for the persisted question owner without passing GitLab credentials into AX. */
export function createPrivateQuestionEvidenceReader(deps: Dependencies) {
  return async (task: Task, runOwner: string, signal?: AbortSignal): Promise<string | undefined> => {
    if (!task.privateReviewQuestion || task.runOwner !== runOwner) return;
    const binding = await deps.questions.load(task.id, runOwner);
    if (!binding) return;
    const user = await deps.userAuth.authenticateUserId(binding.gitlabUserId);
    if (!user || user.id !== binding.gitlabUserId || !hasReadScope(user)) return;
    const level = await deps.projectAccess(user, task.project.id);
    if (level === "unavailable") throw new Error("Private question GitLab project access is unavailable");
    if (level < REPORTER_ACCESS) return;

    return loadAxMrAskContext({
      task, gitlab: deps.gitlabForUser(user), selection: binding.selection, selectionOnly: true, signal,
      stillCurrent: async () => {
        const current = await deps.questions.load(task.id, runOwner);
        return current?.questionId === binding.questionId && current.gitlabUserId === binding.gitlabUserId &&
          current.selection.viewTaskId === binding.selection.viewTaskId;
      },
    });
  };
}
