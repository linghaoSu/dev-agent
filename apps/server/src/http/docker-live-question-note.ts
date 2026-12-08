import { createHash } from "node:crypto";
import { gitLabWebhookNoteId, type WebhookDecisionConfig } from "@ci-agent/gitlab";
import type { GitLabWebhookPayload, MergeRequestRef, ProjectRef, SlashCommand } from "@ci-agent/shared";
import { actorIdentityFromOAuth } from "../actor-identity.ts";
import { REVIEW_QUESTION_MAX_LENGTH } from "../review-question-prompt.ts";
import { DOCKER_LIVE_QUESTION_KEY, readAxLiveQuestionRequest } from "../review-question/public-task.ts";
import { rootedDockerTurn } from "../runtime/docker/live-question-note.ts";
import { readDockerLiveQuestionPin, type DockerLiveQuestionPin } from "../runtime/docker/live-question-task.ts";
import { dockerAskNoteDedupeKey } from "../store.ts";
import { buildProviderRequest, preflightLaunch } from "../task-launch-request.ts";
import { commentMatchesCurrentDiff, verifyUnsignedSessionNote } from "./ax-mr-session.ts";
import { hasReadScope } from "./gitlab-user-auth.ts";
import type { GitLabWebhookRouteDeps } from "./gitlab-webhook.ts";
import { DEVELOPER_ACCESS } from "./route-access.ts";
import { enqueueWithQueuedStatusNote } from "./task-enqueue.ts";

type Input = Pick<GitLabWebhookRouteDeps, "config" | "store" | "gitlabClient" | "userAuth" | "gitlabUserClientFactory" | "launchGate" | "queue" | "statusReporter"> & {
  workerAvailable: boolean;
  project: ProjectRef;
  mergeRequest: MergeRequestRef;
  command: Extract<SlashCommand, { kind: "ask" }>;
  payload: GitLabWebhookPayload;
  webhookAuthenticated: boolean;
  webhookDecisionConfig: WebhookDecisionConfig;
};

/** Bind a canonical note to one confirmed Docker preview before a reply Worker can use it. */
export async function bindCanonicalDockerLiveQuestion(input: Input): Promise<Record<string, unknown>> {
  const refused = (reason: string) => ({ status: "ask_skipped" as const, reason });
  const { command, payload, webhookAuthenticated, config, gitlabClient, store, userAuth, project, mergeRequest } = input;
  const request = readAxLiveQuestionRequest(command.message);
  const projectId = project.id;
  const mergeRequestIid = mergeRequest.iid;
  const noteId = gitLabWebhookNoteId(payload);
  const gitlabUserId = payload.user?.id;
  if (!request || (command.agent !== undefined && command.agent !== "codex") || request.question.length > REVIEW_QUESTION_MAX_LENGTH) {
    return refused("approved_terminal_turn_required");
  }
  if (!store.bindDockerLiveTurnNote || config.serverEgressProxy || config.taskControl) return refused("docker_live_reply_unavailable");
  if (!noteId || typeof gitlabUserId !== "number" || !Number.isSafeInteger(gitlabUserId) || gitlabUserId <= 0 ||
      !gitlabClient?.getMergeRequestNote || payload.object_attributes?.system === true || !userAuth.enabled) return refused("ask_note_unverified");
  const unsigned = webhookAuthenticated ? undefined : await verifyUnsignedSessionNote({ ...input, projectId, mergeRequestIid,
    payload: { ...payload, object_attributes: { ...payload.object_attributes, id: noteId } } });
  const note = webhookAuthenticated
    ? await gitlabClient.getMergeRequestNote(projectId, mergeRequestIid, noteId).catch(() => undefined)
    : unsigned?.note;
  if (!note || String(note.id) !== String(noteId) || note.author?.id !== gitlabUserId || note.author.username !== payload.user?.username ||
      typeof note.body !== "string" || note.body !== payload.object_attributes?.note || note.system !== false ||
      note.internal === true || note.confidential === true || (note.internal !== false && note.confidential !== false)) return refused("ask_note_unverified");
  const noteDigest = createHash("sha256").update(note.body).digest("hex");
  const prior = await store.findTaskByDedupeKey(dockerAskNoteDedupeKey(projectId, mergeRequestIid, noteId));
  const priorPin = prior ? readDockerLiveQuestionPin(prior) : undefined;
  // An edit cannot repurpose an existing ordinary or approved note task.
  if (prior && (priorPin?.approvalId !== request.turnId || priorPin.noteId !== noteId || priorPin.gitlabUserId !== gitlabUserId ||
      priorPin.noteDigest !== noteDigest)) return refused("ask_note_already_used");
  const user = await userAuth.authenticateUserId(gitlabUserId);
  if (!user || user.id !== gitlabUserId || !hasReadScope(user) || Date.parse(user.accessTokenExpiresAt) <= Date.now() ||
      !await userAuth.hasProjectAccess(user, projectId, DEVELOPER_ACCESS)) return refused("gitlab_login_required");
  const client = input.gitlabUserClientFactory(user.accessToken);
  const [mr, lifecycle] = await Promise.all([
    client.getMergeRequest?.(projectId, mergeRequestIid).catch(() => undefined),
    store.getMergeRequestLifecycle(projectId, mergeRequestIid),
  ]);
  const headSha = payload.merge_request?.last_commit?.id;
  if (!headSha || mr?.state !== "opened" || mr.iid !== mergeRequestIid || String(mr.project_id) !== String(projectId) ||
      (mr.sha ?? mr.diff_refs?.head_sha) !== headSha || (mr.diff_refs?.head_sha !== undefined && mr.diff_refs.head_sha !== headSha) ||
      lifecycle?.status !== "OPEN" || lifecycle.headSha !== headSha ||
      (unsigned && !await commentMatchesCurrentDiff({ gitlabClient, projectId, mergeRequestIid }, mr, headSha, unsigned.createdAt))) {
    return refused("merge_request_changed");
  }
  if (prior) {
    if (input.workerAvailable && prior.status === "PENDING" && prior.headSha === headSha && prior.generation === lifecycle.generation) {
      await enqueueWithQueuedStatusNote(prior.id, input.queue, store, input.statusReporter, { updateExistingQueuedNote: false });
    }
    return { status: prior.status === "PENDING" || prior.status === "RUNNING" ? "queued" : prior.status.toLowerCase(), taskId: prior.id, deduped: true };
  }
  for (const source of await store.listOpenMergeRequestSessions(projectId, mergeRequestIid)) {
    if (source.session.gitlabUserId !== gitlabUserId || Date.parse(source.session.expiresAt) <= Date.now()) continue;
    const approval = rootedDockerTurn(source, request.turnId);
    if (!approval || approval.headSha !== headSha || approval.generation !== lifecycle.generation) continue;
    const explicit = { credentialId: approval.credentialId };
    const triggerActor = actorIdentityFromOAuth(user, config.gitlabUrl);
    const preflight = await preflightLaunch(input.launchGate, { project, mergeRequest, agent: "codex", trigger: "SESSION_ASK",
      lockAgent: true, explicit, triggerActor, headSha });
    if (!preflight.admit || preflight.payload.providerPreResolved?.method !== "oauth" ||
        preflight.payload.providerPreResolved.credentialId !== approval.credentialId) return refused("credential_scope_changed");
    if (!await store.bindDockerLiveTurnNote({ source, approvalId: request.turnId, noteId, noteDigest })) break;
    if (!input.workerAvailable) return refused("docker_live_reply_unavailable");
    const pin: DockerLiveQuestionPin = { sourceTaskId: source.task.id, sessionId: source.session.id, approvalId: request.turnId,
      digest: approval.digest, noteId, noteDigest, gitlabUserId, credentialId: approval.credentialId };
    const created = await store.tryCreateTask({ project, mergeRequest, headSha, generation: lifecycle.generation, agent: "codex",
      trigger: "SESSION_ASK", command, triggerActor, verifiedDockerAskNoteId: noteId, dedupeAcrossStatuses: true,
      payload: { ...buildProviderRequest(explicit), ...preflight.payload, runnerRoute: "docker", [DOCKER_LIVE_QUESTION_KEY]: pin } });
    const saved = readDockerLiveQuestionPin(created.task);
    if (saved?.approvalId !== pin.approvalId || saved.noteDigest !== noteDigest || saved.sourceTaskId !== pin.sourceTaskId ||
        saved.sessionId !== pin.sessionId || created.task.generation !== lifecycle.generation || created.task.headSha !== headSha) {
      return refused("ask_note_already_used");
    }
    if (created.task.status === "PENDING") await enqueueWithQueuedStatusNote(created.task.id, input.queue, store,
      input.statusReporter, { updateExistingQueuedNote: false });
    return { status: "queued", taskId: created.task.id, ...(created.created ? {} : { deduped: true }) };
  }
  return refused("approved_terminal_turn_unavailable");
}
