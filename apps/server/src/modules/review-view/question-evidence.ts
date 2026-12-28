import type { Task } from "@ci-agent/shared";

import { loadReviewQuestionContext, type ChatActivity, type GitLabAskReader } from "../../review-question-context.ts";
import { hasReadScope, type AuthenticatedGitLabUser, type GitLabUserAuth } from "../../http/gitlab-user-auth.ts";
import { REPORTER_ACCESS } from "../../http/route-access.ts";
import type { GitLabAccessPort } from "../../ports/gitlab-access.ts";
import { buildPrivateReviewQuestionPrompt } from "../../review-question-prompt.ts";
import type { PrivateReviewQuestionPromptInput, PrivateReviewQuestionTask, ReviewViewAskSelection } from "../../ports/review-view-question.ts";

export interface PrivateQuestionEvidenceAccess {
  integrationParamPrefixes?: string[];
  blobMaxBytes?: number;
  activitySnapshot?: (taskId: string, gitlabUserId: number, read: () => Promise<ChatActivity>) => Promise<ChatActivity>;
  userAuth: Pick<GitLabUserAuth, "authenticateUserId">;
  gitlabForUser: (user: AuthenticatedGitLabUser) => GitLabAskReader;
  projectAccess: GitLabAccessPort["projectAccess"];
}

/** Reloads access for the persisted question owner without passing GitLab credentials into AX. */
export function createPrivateQuestionEvidenceReader(deps: PrivateQuestionEvidenceAccess & {
  questions: Pick<PrivateReviewQuestionTask, "load">;
}) {
  return async (task: Task, runOwner: string, signal?: AbortSignal): Promise<string | undefined> => {
    if (!task.privateReviewQuestion || task.runOwner !== runOwner) return;
    const binding = await deps.questions.load(task.id, runOwner);
    if (!binding) return;
    return readAuthorizedPrivateQuestionEvidence(deps, {
      task, prompt: binding, gitlabUserId: binding.gitlabUserId, selection: binding.selection, signal,
      stillCurrent: async () => {
        const current = await deps.questions.load(task.id, runOwner);
        return current?.questionId === binding.questionId && current.gitlabUserId === binding.gitlabUserId &&
          current.selection.viewTaskId === binding.selection.viewTaskId;
      },
    });
  };
}


export async function readAuthorizedPrivateQuestionEvidence(deps: PrivateQuestionEvidenceAccess, input: {
  task: Task;
  prompt?: PrivateReviewQuestionPromptInput;
  read?: NonNullable<Parameters<typeof loadReviewQuestionContext>[0]["chat"]>["read"];
  gitlabUserId: number;
  selection: ReviewViewAskSelection;
  stillCurrent: () => Promise<boolean>;
  signal?: AbortSignal;
}): Promise<string | undefined> {
  const user = await deps.userAuth.authenticateUserId(input.gitlabUserId);
  if (!user || user.id !== input.gitlabUserId || !hasReadScope(user)) return;
  const level = await deps.projectAccess(user, input.task.project.id);
  if (level === "unavailable") throw new Error("Private question GitLab project access is unavailable");
  if (level < REPORTER_ACCESS) return;
  return loadReviewQuestionContext({
    task: input.task, gitlab: deps.gitlabForUser(user), selection: input.selection,
    signal: input.signal, stillCurrent: input.stillCurrent,
    chat: {
      validateOnly: !input.prompt, read: input.read,
      integrationParamPrefixes: deps.integrationParamPrefixes,
      snapshot: deps.activitySnapshot && (read => deps.activitySnapshot!(input.task.id, input.gitlabUserId, read)),
      // Leave 56 KiB for the latest batch of four reads, even on a large MR.
      maxBytes: 72 * 1024 - (input.prompt ? Buffer.byteLength(buildPrivateReviewQuestionPrompt(input.prompt, "")) : 0),
    },
  });
}
