import { createHash } from "node:crypto";
import { gitLabWebhookNoteId, type WebhookDecisionConfig } from "@ci-agent/gitlab";
import type { GitLabWebhookPayload, MergeRequestRef, ProjectRef, SlashCommand } from "@ci-agent/shared";
import { actorIdentityFromOAuth } from "../actor-identity.ts";
import { REVIEW_QUESTION_MAX_LENGTH } from "../review-question-prompt.ts";
import { readAxLiveQuestionRequest } from "../review-question/public-task.ts";
import { rootedDockerTurn } from "../runtime/docker/live-question-note.ts";
import { dockerAskNoteDedupeKey } from "../store.ts";
import { preflightLaunch } from "../task-launch-request.ts";
import { commentMatchesCurrentDiff, verifyUnsignedSessionNote } from "./ax-mr-session.ts";
import { hasReadScope } from "./gitlab-user-auth.ts";
import type { GitLabWebhookRouteDeps } from "./gitlab-webhook.ts";
import { DEVELOPER_ACCESS } from "./route-access.ts";

type Input = Pick<GitLabWebhookRouteDeps, "config" | "store" | "gitlabClient" | "userAuth" | "gitlabUserClientFactory" | "launchGate"> & {
  project: ProjectRef;
  mergeRequest: MergeRequestRef;
  command: Extract<SlashCommand, { kind: "ask" }>;
  payload: GitLabWebhookPayload;
  webhookAuthenticated: boolean;
  webhookDecisionConfig: WebhookDecisionConfig;
};

/** Bind a canonical note to one confirmed Docker preview before a reply Worker can use it. */
export async function bindCanonicalDockerLiveQuestion(input: Input): Promise<{ status: "ask_skipped"; reason: string }> {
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
  // Preserve ordinary Docker replay ownership. An edit cannot repurpose an existing note task.
  if (await store.findTaskByDedupeKey(dockerAskNoteDedupeKey(projectId, mergeRequestIid, noteId))) return refused("ask_note_already_used");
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
  for (const source of await store.listOpenMergeRequestSessions(projectId, mergeRequestIid)) {
    if (source.session.gitlabUserId !== gitlabUserId || Date.parse(source.session.expiresAt) <= Date.now()) continue;
    const approval = rootedDockerTurn(source, request.turnId);
    if (!approval || approval.headSha !== headSha || approval.generation !== lifecycle.generation) continue;
    const preflight = await preflightLaunch(input.launchGate, { project, mergeRequest, agent: "codex", trigger: "SESSION_ASK",
      lockAgent: true, explicit: { credentialId: approval.credentialId }, triggerActor: actorIdentityFromOAuth(user, config.gitlabUrl), headSha });
    if (!preflight.admit || preflight.payload.providerPreResolved?.method !== "oauth" ||
        preflight.payload.providerPreResolved.credentialId !== approval.credentialId) return refused("credential_scope_changed");
    const noteDigest = createHash("sha256").update(note.body).digest("hex");
    if (await store.bindDockerLiveTurnNote({ source, approvalId: request.turnId, noteId, noteDigest })) return refused("docker_live_reply_unavailable");
    break;
  }
  return refused("approved_terminal_turn_unavailable");
}
