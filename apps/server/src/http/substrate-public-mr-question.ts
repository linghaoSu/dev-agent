import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { NativeTurnPort } from "../runtime/substrate/session-turn-attachment.ts";
import { GitLabRequestError, mergeRequestFromPayload, projectFromPayload, type WebhookDecisionConfig } from "@ci-agent/gitlab";
import type { GitLabWebhookPayload, SlashCommand } from "@ci-agent/shared";

import { actorIdentityFromOAuth } from "../actor-identity.ts";
import { emptyPublishedReviewNoteId, isPublishedNote, isReportedCodexReview, isVerifiedEmptyReviewNote, publishedReviewOAuthCredentialId } from "../review-question/published-review.ts";
import { matchesPublicMrQuestionCommand, publicMrQuestionFromTask, readApprovedTurnRequest, publicMrQuestionDedupeSuffix, isReportedPublicAnswer, type PublicMrQuestion } from "../review-question/public-task.ts";
import { REVIEW_QUESTION_MAX_LENGTH } from "../review-question-prompt.ts";
import { isPinnedSubstrateReview } from "../runner-route.ts";
import { buildProviderRequest, preflightLaunch } from "../task-launch-request.ts";
import type { GitLabWebhookRouteDeps } from "./gitlab-webhook.ts";
import { hasReadScope } from "./gitlab-user-auth.ts";
import { commentMatchesCurrentDiff, verifyUnsignedSessionNote } from "./substrate-mr-session.ts";
import { DEVELOPER_ACCESS, REPORTER_ACCESS } from "./route-access.ts";
import { enqueueWithQueuedStatusNote } from "./task-enqueue.ts";

function missingGitLabEvidence(error: unknown): undefined {
  if (error instanceof GitLabRequestError && [401, 403, 404].includes(error.statusCode)) return;
  throw error;
}

export async function queueSubstratePublicMrQuestion(input: Pick<GitLabWebhookRouteDeps,
  "config" | "store" | "gitlabClient" | "userAuth" | "gitlabUserClientFactory" | "launchGate" | "queue" | "statusReporter"> & {
  turns?: Pick<NativeTurnPort, "bind"> & {
    source(approvalId: string, gitlabUserId: number): { taskId: string; sessionId: string } | undefined;
  };
  payload: GitLabWebhookPayload;
  command: Extract<SlashCommand, { kind: "ask" }>;
  webhookAuthenticated: boolean;
  webhookDecisionConfig: WebhookDecisionConfig;
}): Promise<Record<string, unknown>> {
  const { payload, command, gitlabClient, store, userAuth } = input;
  const selected = command.message.startsWith("approved-terminal-turn=");
  const request = selected && input.turns ? readApprovedTurnRequest(command.message) : undefined;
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
    if (!selected || !input.turns) await gitlabClient.createMergeRequestNote?.({ projectId, mergeRequestIid, body });
    return refused(reason);
  };
  const user = await userAuth.authenticateUserId(userId);
  const access = user && user.id === userId && hasReadScope(user) && Date.parse(user.accessTokenExpiresAt) > Date.now()
    ? await userAuth.projectAccessLevel(user, projectId)
    : 0;
  if (access === "unavailable") throw new GitLabRequestError(503, "GitLab project membership temporarily unavailable");
  if (!user || access < REPORTER_ACCESS) {
    return refuse("gitlab_login_required", "请先在控制台用发表评论的 GitLab 账号登录，并确认有权读取此 MR，然后重新发送 /ask。");
  }
  if (command.agent && command.agent !== "codex") return refuse("agent_unsupported", "MR /ask 目前需要本人绑定的 Codex OAuth。");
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
  if (selected && input.turns && (!request || access < DEVELOPER_ACCESS || !mr.id ||
      !isPublishedNote(note, String(noteId), { projectId, iid: mergeRequestIid, mrId: mr.id, botId: userId }) ||
      !matchesPublicMrQuestionCommand(note.body, command) || (mr.diff_refs?.head_sha !== undefined && mr.diff_refs.head_sha !== headSha))) {
    return refused("approved_terminal_turn_unavailable");
  }
  if ((request?.question ?? command.message).length > REVIEW_QUESTION_MAX_LENGTH) {
    return refuse("question_too_long", `/ask 最多支持 ${REVIEW_QUESTION_MAX_LENGTH} 个字符，请缩短问题后重新发送。`);
  }
  const generation = lifecycle.generation;
  const [tasks, view, active] = await Promise.all([
    store.listTaskGroupTasks(`mr:${projectId}:${mergeRequestIid}`),
    store.getLatestReviewView(projectId, mergeRequestIid, generation),
    store.listOpenMergeRequestSessions(projectId, mergeRequestIid),
  ]);
  const scope = { projectId, iid: mergeRequestIid, generation, headSha };
  const source = request && input.turns?.source(request.turnId, userId);
  const owned = active.find(({ session, task }) => session.gitlabUserId === userId && Date.parse(session.expiresAt) > Date.now() &&
    isPinnedSubstrateReview(task) && (!request || (source && task.id === source.taskId && session.id === source.sessionId)));
  let botIdentity: ReturnType<NonNullable<typeof gitlabClient.getCurrentUser>> | undefined;
  let review: { taskId: string; credentialId: string } | undefined;
  if (request && (!owned || owned.session.agent !== "codex" || owned.session.status !== "OPEN" ||
      owned.task.status !== "COMPLETED")) return refused("approved_terminal_turn_unavailable");
  for (const task of tasks) {
    if (request && task.id !== owned?.task.id) continue;
    if (task.triggerActor?.gitlabUserId !== userId || !isReportedCodexReview(task, scope)) continue;
    const discussions = task.publishedReviewDiscussions ??
      (view?.headSha === headSha && view.reviewTaskId === task.id ? view.findingDiscussions : undefined);
    const credentialId = publishedReviewOAuthCredentialId(task);
    if (!credentialId) continue;
    const credential = await store.getCredential(credentialId);
    if (credential?.agent !== "codex" || credential.method !== "oauth" ||
        credential.ownerGitlabUserId !== userId || credential.disabledReason) continue;
    if (!discussions?.length) {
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
    review = { taskId: task.id, credentialId: credential.id };
    break;
  }
  if (!review) {
    return refuse("published_review_required", "请先用本人绑定的 Codex OAuth 在当前提交完成一次公开评审。/ask 读取已公开的意见和当前差异。");
  }
  if (!request && (owned || selected)) {
    return refuse("session_active", "请先在控制台关闭当前终端，再重新发送 /ask。此命令只读取公开评审，不会读取终端会话。");
  }
  const pin: PublicMrQuestion = { reviewTaskId: review.taskId, noteId, gitlabUserId: userId, credentialId: review.credentialId };
  const previous = tasks.find(task => isReportedPublicAnswer(task, scope, pin));
  if (request && owned) pin.liveSelection = { sessionId: owned.session.id, turnId: request.turnId };
  else if (previous) pin.previousAnswerTaskId = previous.id;
  const triggerActor = actorIdentityFromOAuth(user, input.config.gitlabUrl);
  const explicit = { credentialId: review.credentialId };
  const route = { runnerSubstrateReview: true, axPublicMrQuestion: pin };
  const preflight = await preflightLaunch(input.launchGate, {
    project, mergeRequest, agent: "codex", trigger: "SESSION_ASK", lockAgent: true,
    explicit, triggerActor, headSha, payload: route,
  });
  if (!preflight.admit || preflight.payload.providerPreResolved?.credentialId !== review.credentialId ||
      preflight.payload.providerPreResolved.method !== "oauth") {
    return refuse("credential_scope_changed", "当前项目无法使用此前评审时本人绑定的 Codex OAuth。请检查凭证绑定后重新发送 /ask。");
  }
  if (request) {
    if (!input.turns || !pin.liveSelection || !note.body) return refused("approved_terminal_turn_unavailable");
    const noteDigest = createHash("sha256").update(note.body).digest("hex");
    const matches = (task: typeof tasks[number]) => task.generation === generation && task.headSha === headSha &&
      isPinnedSubstrateReview(task) && !task.statusNoteId && isDeepStrictEqual(publicMrQuestionFromTask(task), pin) &&
      (task.payload as Record<string, unknown>)?.substrateTurnNoteDigest === noteDigest;
    const prior = tasks.find(task => publicMrQuestionFromTask(task)?.noteId === noteId);
    if (prior && !matches(prior)) return refused("ask_note_already_used");
    if (!await input.turns.bind({
      taskId: review.taskId, sessionId: pin.liveSelection.sessionId, gitlabUserId: userId, credentialId: review.credentialId,
      projectId, mergeRequestIid, generation, headSha, approvalId: request.turnId, noteId, noteDigest,
    }, AbortSignal.timeout(30_000))) return refused("approved_terminal_turn_unavailable");

    // Use the verified GitLab note identity across backends, generations and edits.
    // This path never creates or updates an intermediate public status note.
    const { task, created } = await store.tryCreateTask({ project, mergeRequest, headSha, generation, agent: "codex",
      trigger: "SESSION_ASK", command, triggerActor, verifiedDockerAskNoteId: noteId, dedupeAcrossStatuses: true,
      payload: { ...buildProviderRequest(explicit), ...preflight.payload, ...route, substrateTurnNoteDigest: noteDigest },
    });
    if (!matches(task)) return refused("ask_note_already_used");
    if (task.status === "PENDING") await input.queue.enqueue(task.id);
    return { status: "queued", taskId: task.id, ...(!created ? { deduped: true } : {}) };
  }
  const { task } = await store.tryCreateTask({ project, mergeRequest, headSha, generation, agent: "codex", trigger: "SESSION_ASK",
    command, triggerActor, dedupeSuffix: publicMrQuestionDedupeSuffix(noteId),
    payload: { ...route, ...buildProviderRequest(explicit), ...preflight.payload },
  });
  // Both queue adapters deduplicate by task ID. A pending row can survive a failed
  // enqueue, so redelivery resubmits it without updating a note already in use.
  if (task.status === "PENDING") {
    await enqueueWithQueuedStatusNote(task.id, input.queue, store, input.statusReporter, { updateExistingQueuedNote: false });
  }
  return { status: "queued", taskId: task.id };
}
