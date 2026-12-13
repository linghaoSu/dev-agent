import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { GitLabClient } from "@ci-agent/gitlab";
import type { Task } from "@ci-agent/shared";
import type { CredentialAttributionResolver } from "../../credential-attribution.ts";
import { hasReadScope, type GitLabUserAuth } from "../../http/gitlab-user-auth.ts";
import { DEVELOPER_ACCESS } from "../../http/route-access.ts";
import { matchesPublicMrQuestionCommand } from "../../review-question/public-task.ts";
import { isPublishedNote, isReportedCodexReview, publishedReviewOAuthCredentialId } from "../../review-question/published-review.ts";
import { isPinnedSubstrateReview } from "../../runner-route.ts";
import type { TaskStore } from "../../store.ts";
import { nativeAnswerScope, type LiveAnswerAttempt } from "./live-answer-worker.ts";

type Scope = LiveAnswerAttempt["scope"];
type Dependencies = {
  store: Pick<TaskStore, "getTask" | "getSession" | "getMergeRequestLifecycle" | "getCredential">;
  userAuth: Pick<GitLabUserAuth, "authenticateUserId" | "projectAccessLevel">;
  gitlabForUser(accessToken: string): Pick<GitLabClient, "getMergeRequest" | "getMergeRequestNote">;
  resolveCredentialAttribution: CredentialAttributionResolver;
};

/** The authenticated GitLab author and the current application binding must
 * both still agree with the immutable approved selection. This never reads
 * terminal contents or posts a note. The caller separately verifies the
 * attachment, input revision, grant and execution claim. */
export function createLiveAnswerAccess(deps: Dependencies) {
  async function current(task: Task, scope: Scope) {
    const { store } = deps;
    const { projectId, mergeRequestIid: iid, gitlabUserId, credentialId, generation, headSha } = scope;
    const [latest, source, session, mr, credential] = await Promise.all([
      store.getTask(task.id), store.getTask(scope.taskId), store.getSession(scope.taskId),
      store.getMergeRequestLifecycle(projectId, iid), store.getCredential(credentialId),
    ]);
    return latest?.status === "RUNNING" && latest.runOwner === task.runOwner &&
      isDeepStrictEqual(nativeAnswerScope(latest), scope) && isDeepStrictEqual(latest.command, task.command) &&
      mr?.status === "OPEN" && mr.generation === generation && mr.headSha === headSha &&
      isReportedCodexReview(source, { projectId, iid, generation, headSha }) &&
      source.id === scope.taskId && source.status === "COMPLETED" && isPinnedSubstrateReview(source) &&
      source.triggerActor?.gitlabUserId === gitlabUserId && publishedReviewOAuthCredentialId(source) === credentialId &&
      session?.id === scope.sessionId && session.taskId === scope.taskId && session.gitlabUserId === gitlabUserId &&
      session.status === "OPEN" && session.agent === "codex" && Date.parse(session.expiresAt) > Date.now() &&
      credential?.id === credentialId && credential.ownerGitlabUserId === gitlabUserId &&
      credential.method === "oauth" && credential.agent === "codex" && !credential.disabledReason;
  }

  return async function authorize(task: Task, scope: Scope, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || !task.runOwner || task.status !== "RUNNING" || !isDeepStrictEqual(nativeAnswerScope(task), scope) ||
        task.command?.kind !== "ask" || (task.command.agent && task.command.agent !== "codex")) return false;
    const { projectId, mergeRequestIid: iid, gitlabUserId, noteId, noteDigest, headSha } = scope;
    try {
      const user = await deps.userAuth.authenticateUserId(gitlabUserId);
      if (!user || user.id !== gitlabUserId || !hasReadScope(user) ||
          !(Date.parse(user.accessTokenExpiresAt) > Date.now()) || signal.aborted) return false;
      const level = await deps.userAuth.projectAccessLevel(user, projectId);
      if (level === "unavailable" || !(level >= DEVELOPER_ACCESS) || signal.aborted) return false;
      const gitlab = deps.gitlabForUser(user.accessToken);
      const [mr, note, attribution] = await Promise.all([
        gitlab.getMergeRequest(projectId, iid, signal),
        gitlab.getMergeRequestNote(projectId, iid, noteId, { signal, maxBytes: 64 * 1024 }),
        deps.resolveCredentialAttribution(task),
      ]);
      if (signal.aborted || attribution?.credentialId !== scope.credentialId || mr?.state !== "opened" ||
          !mr.id || mr.project_id !== projectId || mr.iid !== iid || (mr.sha ?? mr.diff_refs?.head_sha) !== headSha ||
          (mr.diff_refs?.head_sha !== undefined && mr.diff_refs.head_sha !== headSha) ||
          !isPublishedNote(note, String(noteId), { projectId, iid, mrId: mr.id, botId: gitlabUserId }) ||
          createHash("sha256").update(note.body).digest("hex") !== noteDigest ||
          !matchesPublicMrQuestionCommand(note.body, task.command)) return false;
      return await current(task, scope) && !signal.aborted && Date.parse(user.accessTokenExpiresAt) > Date.now();
    } catch {
      // A failed membership or source read is not evidence. Never propagate
      // transport messages containing request or note data.
      return false;
    }
  };
}
