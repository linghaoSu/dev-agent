import type { Task } from "@ci-agent/shared";

import { loadReviewQuestionContext, type ChatActivity, type GitLabAskReader } from "../../review-question-context.ts";
import { hasReadScope, type AuthenticatedGitLabUser, type GitLabUserAuth } from "../../http/gitlab-user-auth.ts";
import { DEVELOPER_ACCESS } from "../../http/route-access.ts";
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
  if (level < DEVELOPER_ACCESS) return;
  const overhead = input.prompt ? Buffer.byteLength(buildPrivateReviewQuestionPrompt(input.prompt, "")) : 0;
  const limit = 128 * 1024 - overhead;
  return loadReviewQuestionContext({
    task: input.task, gitlab: deps.gitlabForUser(user), selection: input.selection,
    signal: input.signal, stillCurrent: input.stillCurrent,
    chat: {
      validateOnly: !input.prompt, read: input.read,
      integrationParamPrefixes: deps.integrationParamPrefixes,
      snapshot: deps.activitySnapshot && (read => deps.activitySnapshot!(input.task.id, input.gitlabUserId, read)),
      // Only continuations need room for reads. Keep the full signed input on the first request.
      maxBytes: input.read ? Math.min(limit, Math.max(limit - 56 * 1024, 40 * 1024)) : limit,
    },
  });
}
