import { GitLabRequestError, mergeRequestFromPayload, projectFromPayload, type WebhookDecisionConfig } from "@ci-agent/gitlab";
import type { GitLabWebhookPayload, SlashCommand, Task } from "@ci-agent/shared";

import { actorIdentityFromOAuth } from "../actor-identity.ts";
import { emptyPublishedReviewNoteId, isReportedCodexReview, isVerifiedEmptyReviewNote } from "../review-question/published-review.ts";
import { axPublicMrQuestionDedupeSuffix, isReportedAxPublicAnswer, type AxPublicMrQuestion } from "../review-question/public-task.ts";
import { providerResolvedFromTask } from "../provider-config.ts";
import { REVIEW_QUESTION_MAX_LENGTH } from "../review-question-prompt.ts";
import { savedRunnerRoute } from "../runner-route.ts";
import type { OpenMergeRequestSession } from "../store.ts";
import { buildProviderRequest, preflightLaunch } from "../task-launch-request.ts";
import type { GitLabWebhookRouteDeps } from "./gitlab-webhook.ts";
import { hasReadScope } from "./gitlab-user-auth.ts";
import { commentMatchesCurrentDiff, verifyUnsignedSessionNote } from "./ax-mr-session.ts";
import { REPORTER_ACCESS } from "./route-access.ts";
import { enqueueWithQueuedStatusNote } from "./task-enqueue.ts";

function missingGitLabEvidence(error: unknown): undefined {
  if (error instanceof GitLabRequestError && [401, 403, 404].includes(error.statusCode)) return;
  throw error;
}

export type ContinueAxLiveQuestion = (input: {
  source: OpenMergeRequestSession;
  task: Task;
  assertAuthorization: () => Promise<void>;
}) => void;

export async function queueAxPublicMrQuestion(input: Pick<GitLabWebhookRouteDeps,
  "config" | "store" | "gitlabClient" | "userAuth" | "gitlabUserClientFactory" | "launchGate" | "queue" | "statusReporter" | "continueAxLiveQuestion"> & {
  payload: GitLabWebhookPayload;
  command: Extract<SlashCommand, { kind: "ask" }>;
  webhookAuthenticated: boolean;
  webhookDecisionConfig: WebhookDecisionConfig;
}): Promise<Record<string, unknown>> {
  const { payload, command, gitlabClient, store, userAuth } = input;
  const project = projectFromPayload(payload);
  const mergeRequest = mergeRequestFromPayload(payload);
  const { id: projectId } = project;
  const { iid: mergeRequestIid } = mergeRequest;
  const noteId = payload.object_attributes?.id;
  const userId = payload.user?.id;
  const refused = (reason: string) => ({ status: "ask_skipped", reason });
  if ((!input.webhookAuthenticated && input.config.webhookSecret) ||
      typeof noteId !== "number" || !Number.isSafeInteger(noteId) || noteId <= 0 ||
      typeof userId !== "number" || !Number.isSafeInteger(userId) || userId <= 0 ||
      !gitlabClient?.getMergeRequestNote) return refused("gitlab_webhook_auth_required");
  const unsigned = input.webhookAuthenticated ? undefined : await verifyUnsignedSessionNote({
    payload, gitlabClient, projectId, mergeRequestIid, webhookDecisionConfig: input.webhookDecisionConfig,
    onReadError: missingGitLabEvidence,
  });
  const note = input.webhookAuthenticated
    ? await gitlabClient.getMergeRequestNote(projectId, mergeRequestIid, noteId).catch(missingGitLabEvidence)
    : unsigned?.note;
  if (!note || String(note.id) !== String(noteId) || note.author?.id !== userId || note.body !== payload.object_attributes?.note ||
      note.system !== false || note.internal === true || note.confidential === true ||
      (note.internal !== false && note.confidential !== false)) return refused("public_note_unverified");
  const refuse = async (reason: string, body: string) => {
    await gitlabClient.createMergeRequestNote?.({ projectId, mergeRequestIid, body });
    return refused(reason);
  };
  if (input.config.taskControl) {
    return refuse("controlled_ax_question_unsupported", "此项目使用受控 AX 执行，暂不支持 MR /ask。请在终端中提问。");
  }
  const user = await userAuth.authenticateUserId(userId);
  const access = user && user.id === userId && hasReadScope(user) && Date.parse(user.accessTokenExpiresAt) > Date.now()
    ? await userAuth.projectAccessLevel(user, projectId)
    : 0;
  if (access === "unavailable") throw new GitLabRequestError(503, "GitLab project membership temporarily unavailable");
  if (!user || access < REPORTER_ACCESS) {
    return refuse("gitlab_login_required", "请先在控制台用发表评论的 GitLab 账号登录，并确认有权读取此 MR，然后重新发送 /ask。");
  }
  if (command.agent && command.agent !== "codex") return refuse("agent_unsupported", "AX 的 MR /ask 目前需要本人绑定的 Codex OAuth。");
  const headSha = payload.merge_request?.last_commit?.id;
  const mrClient = input.gitlabUserClientFactory(user.accessToken);
  if (!mrClient.getMergeRequest) throw new Error("Unavailable caller MR client");
  const mr = await mrClient.getMergeRequest(projectId, mergeRequestIid).catch(missingGitLabEvidence);
  const lifecycle = await store.getMergeRequestLifecycle(projectId, mergeRequestIid);
  if (!headSha || !/^[a-f0-9]{40}$/.test(headSha) || mr?.state !== "opened" || mr.iid !== mergeRequestIid ||
      mr.project_id !== projectId || mr.sha !== headSha || lifecycle?.status !== "OPEN" || lifecycle.headSha !== headSha) {
    return refuse("merge_request_changed", "无法确认这条问题属于当前 MR 提交。请在当前版本重新发送 /ask。");
  }
  if (unsigned && !await commentMatchesCurrentDiff(
    { gitlabClient, projectId, mergeRequestIid, onReadError: missingGitLabEvidence }, mr, headSha, unsigned.createdAt,
  )) {
    return refused("public_note_head_unverified");
  }
  if (command.message.length > REVIEW_QUESTION_MAX_LENGTH) {
    return refuse("question_too_long", `AX /ask 最多支持 ${REVIEW_QUESTION_MAX_LENGTH} 个字符，请缩短问题后重新发送。`);
  }
  const generation = lifecycle.generation;
  const [tasks, view, active] = await Promise.all([
    store.listTaskGroupTasks(`mr:${projectId}:${mergeRequestIid}`),
    store.getLatestReviewView(projectId, mergeRequestIid, generation),
    store.listOpenMergeRequestSessions(projectId, mergeRequestIid),
  ]);
  const owned = active.find(({ session, task }) => session.gitlabUserId === userId && Date.parse(session.expiresAt) > Date.now() && savedRunnerRoute(task) === "ax");
  const approved = owned && input.continueAxLiveQuestion && /^approved-terminal-turn=[a-f0-9-]{36}\n[^\s]/.test(command.message) ? owned : undefined;
  const scope = { projectId, iid: mergeRequestIid, generation, headSha };
  let botIdentity: ReturnType<NonNullable<typeof gitlabClient.getCurrentUser>> | undefined;
  let review: { taskId: string; credentialId: string; method: "oauth" | "apikey" } | undefined;
  for (const task of tasks) {
    if (task.triggerActor?.gitlabUserId !== userId || !isReportedCodexReview(task, scope)) continue;
    if (approved && approved.task.id !== task.id) continue;
    const discussions = task.publishedReviewDiscussions ??
      (view?.headSha === headSha && view.reviewTaskId === task.id ? view.findingDiscussions : undefined);
    const provider = providerResolvedFromTask(task);
    if (provider?.actual !== "default" || !provider.credentialId) continue;
    const method = provider.nativeMethod === "oauth" ? "oauth" : approved && provider.nativeMethod === "apiKey" ? "apikey" : undefined;
    if (!method) continue;
    const credential = await store.getCredential(provider.credentialId);
    if (credential?.agent !== "codex" || credential.method !== method ||
        credential.ownerGitlabUserId !== userId || credential.disabledReason) continue;
    if (!approved && !discussions?.length) {
      const emptyNoteId = emptyPublishedReviewNoteId(task);
      if (!emptyNoteId || !mr.id || !gitlabClient.getCurrentUser) continue;
      botIdentity ??= gitlabClient.getCurrentUser();
      const bot = await botIdentity.catch(missingGitLabEvidence);
      if (!bot?.id || bot.username?.toLowerCase() !== input.config.botUsername.toLowerCase()) continue;
      const emptyNote = await gitlabClient.getMergeRequestNote(projectId, mergeRequestIid, emptyNoteId, {
        signal: AbortSignal.timeout(30_000), maxBytes: 512 * 1024,
      }).catch(missingGitLabEvidence);
      if (!isVerifiedEmptyReviewNote(emptyNote, task, { ...scope, mrId: mr.id, botId: bot.id })) continue;
    }
    review = { taskId: task.id, credentialId: credential.id, method };
    break;
  }
  if (!review) {
    return refuse("published_review_required", "请先用本人绑定的 Codex OAuth 在当前提交完成一次公开评审。AX /ask 读取已公开的意见和当前差异。");
  }
  if (owned && !approved) {
    return refuse("ax_session_active", "请先在控制台关闭当前 AX 终端，再重新发送 /ask。此命令只读取公开评审，不会读取终端会话。");
  }
  const pin: AxPublicMrQuestion = { reviewTaskId: review.taskId, noteId, gitlabUserId: userId, credentialId: review.credentialId };
  const credentialMethod = review.method;
  const previous = approved ? undefined : tasks.find(task => isReportedAxPublicAnswer(task, scope, pin));
  if (previous) pin.previousAnswerTaskId = previous.id;
  const triggerActor = actorIdentityFromOAuth(user, input.config.gitlabUrl);
  const explicit = { credentialId: review.credentialId };
  const route = { runnerRoute: "ax", axPublicMrQuestion: pin };
  const preflight = await preflightLaunch(input.launchGate, {
    project, mergeRequest, agent: "codex", trigger: "SESSION_ASK", lockAgent: true,
    explicit, triggerActor, headSha, payload: route,
  });
  if (!preflight.admit || preflight.payload.providerPreResolved?.credentialId !== review.credentialId ||
      preflight.payload.providerPreResolved.method !== credentialMethod) {
    return refuse("credential_scope_changed", "当前项目无法使用此前评审时本人绑定的 Codex OAuth。请检查凭证绑定后重新发送 /ask。");
  }
  const { task, created } = await store.tryCreateTask({ project, mergeRequest, headSha, generation, agent: "codex", trigger: "SESSION_ASK",
    command, triggerActor, dedupeSuffix: axPublicMrQuestionDedupeSuffix(noteId),
    payload: { ...route, ...buildProviderRequest(explicit), ...preflight.payload },
  });
  if (approved && input.continueAxLiveQuestion) {
    if (created) input.continueAxLiveQuestion({ source: approved, task, async assertAuthorization() {
      const currentUser = await userAuth.authenticateUserId(userId);
      if (!currentUser || currentUser.id !== userId || !hasReadScope(currentUser) || Date.parse(currentUser.accessTokenExpiresAt) <= Date.now()) {
        throw new Error("AX question owner authorization changed");
      }
      const currentClient = input.gitlabUserClientFactory(currentUser.accessToken);
      const [currentAccess, currentMr, currentSession, currentLifecycle, currentNote, currentCredential] = await Promise.all([
        userAuth.projectAccessLevel(currentUser, projectId), currentClient.getMergeRequest?.(projectId, mergeRequestIid),
        store.getSession(approved.task.id), store.getMergeRequestLifecycle(projectId, mergeRequestIid),
        gitlabClient.getMergeRequestNote!(projectId, mergeRequestIid, noteId), store.getCredential(pin.credentialId),
      ]);
      if (currentAccess === "unavailable" || currentAccess < REPORTER_ACCESS || currentMr?.state !== "opened" ||
          currentMr.iid !== mergeRequestIid || currentMr.project_id !== projectId || currentMr.sha !== headSha ||
          currentLifecycle?.status !== "OPEN" || currentLifecycle.generation !== generation || currentLifecycle.headSha !== headSha ||
          currentSession?.status !== "OPEN" || currentSession.id !== approved.session.id || currentSession.gitlabUserId !== userId ||
          Date.parse(currentSession.expiresAt) <= Date.now() || !currentCredential || currentCredential.ownerGitlabUserId !== userId ||
          currentCredential.agent !== "codex" || currentCredential.method !== credentialMethod || currentCredential.disabledReason ||
          String(currentNote.id) !== String(noteId) || currentNote.author?.id !== userId || currentNote.body !== note.body ||
          currentNote.system !== false || currentNote.internal === true || currentNote.confidential === true ||
          (currentNote.internal !== false && currentNote.confidential !== false)) throw new Error("AX question authority changed");
    } });
    return { status: "queued", taskId: task.id };
  }
  // Both queue adapters deduplicate by task ID. A pending row can survive a failed
  // enqueue, so redelivery resubmits it without updating a note already in use.
  if (task.status === "PENDING") {
    await enqueueWithQueuedStatusNote(task.id, input.queue, store, input.statusReporter, { updateExistingQueuedNote: false });
  }
  return { status: "queued", taskId: task.id };
}
