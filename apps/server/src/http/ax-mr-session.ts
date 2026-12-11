import { shouldProcessSlashCommand, type GitLabMergeRequestDetails, type WebhookDecisionConfig } from "@ci-agent/gitlab";
import type { AgentName, GitLabWebhookPayload } from "@ci-agent/shared";
import type { ServerAppDependencies } from "../app.ts";
import { isPinnedSubstrateReview, savedRunnerRoute } from "../runner-route.ts";
import { SessionActionError } from "../store.ts";
import { hasWriteScope, type GitLabUserAuth } from "./gitlab-user-auth.ts";
import { openAxTaskSession, readAxSessionMergeRequest } from "./ax-session-open.ts";
import { DEVELOPER_ACCESS } from "./route-access.ts";

type AxMrSessionInput = Parameters<typeof openAxTaskSession>[0] & {
  payload: GitLabWebhookPayload;
  action: "open" | "url";
  publicBaseUrl: string;
  projectId: number;
  mergeRequestIid: number;
  requestedAgent?: AgentName;
  webhookAuthenticated: boolean;
  webhookDecisionConfig: WebhookDecisionConfig;
  store: Pick<ServerAppDependencies["store"], "findAxMergeRequestSessionSource" | "findSubstrateMergeRequestSessionSource" | "listOpenMergeRequestSessions" | "consumeAxMrSessionNote">;
  sessions: Pick<NonNullable<ServerAppDependencies["sessions"]>, "axSessionsAvailable" | "substrateSessionsAvailable">;
  gitlabClient: ServerAppDependencies["gitlabClient"];
  userAuth: Pick<GitLabUserAuth, "enabled" | "authenticateUserId" | "hasProjectAccess">;
};

const UNSIGNED_NOTE_REQUESTS_PER_MINUTE = 8;
const UNSIGNED_NOTE_IN_FLIGHT = 2;
const MINUTE_MS = 60_000;
const UNSIGNED_NOTE_MAX_AGE_MS = 15 * 60 * 1000;
const GITLAB_CLOCK_SKEW_MS = 60 * 1000;

/** Unsigned attempts share an app-wide budget, independent of any claimed project or user. */
export function createUnsignedAxMrSessionAdmission() {
  const starts: number[] = [];
  let inFlight = 0;
  return () => {
    const now = performance.now();
    while (starts[0] !== undefined && starts[0] <= now - MINUTE_MS) starts.shift();
    if (starts.length >= UNSIGNED_NOTE_REQUESTS_PER_MINUTE || inFlight >= UNSIGNED_NOTE_IN_FLIGHT) return;
    starts.push(now);
    inFlight += 1;
    return () => { inFlight -= 1; };
  };
}

function gitLabTimestamp(value?: string): number {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    ? Date.parse(value)
    : NaN;
}

function canUseNoteAt(createdAt: number, now: number): boolean {
  return createdAt >= now - UNSIGNED_NOTE_MAX_AGE_MS && createdAt <= now + GITLAB_CLOCK_SKEW_MS;
}

function isGitLabId(id: unknown): id is number {
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0;
}

export async function verifyUnsignedSessionNote({
  payload, gitlabClient, projectId, mergeRequestIid, webhookDecisionConfig, onReadError = () => undefined,
}: Pick<AxMrSessionInput, "payload" | "gitlabClient" | "projectId" | "mergeRequestIid" | "webhookDecisionConfig"> & {
  onReadError?: (error: unknown) => undefined;
}) {
  const noteId = payload.object_attributes?.id;
  const body = payload.object_attributes?.note;
  if (!isGitLabId(noteId) || typeof body !== "string") return;
  const readNote = gitlabClient?.getMergeRequestNote?.bind(gitlabClient);
  if (!readNote) return;
  const note = await Promise.resolve().then(() => readNote(projectId, mergeRequestIid, noteId)).catch(onReadError);
  const authorId = note?.author?.id;
  if (note?.id !== noteId || note.body !== body || note.system !== false ||
      !isGitLabId(authorId) || authorId !== payload.user?.id ||
      !shouldProcessSlashCommand({ ...payload, user: { id: authorId, username: note.author?.username } }, webhookDecisionConfig)) return;
  return { noteId, authorId, createdAt: gitLabTimestamp(note.created_at), note };
}

export async function commentMatchesCurrentDiff(
  input: Pick<AxMrSessionInput, "gitlabClient" | "projectId" | "mergeRequestIid"> & {
    onReadError?: (error: unknown) => undefined;
  },
  mergeRequest: GitLabMergeRequestDetails, headSha: string, noteCreatedAt: number): Promise<boolean> {
  const { gitlabClient, projectId, mergeRequestIid } = input;
  if (!isGitLabId(mergeRequest.id)) return false;
  const versions = await gitlabClient?.listMergeRequestDiffVersions?.(projectId, mergeRequestIid).catch(input.onReadError ?? (() => undefined));
  if (!Array.isArray(versions) || !versions.length) return false;
  const ordered = versions.map(version => ({ version, createdAt: gitLabTimestamp(version?.created_at) }));
  if (ordered.some(({ version, createdAt }) => version?.merge_request_id !== mergeRequest.id || !Number.isFinite(createdAt))) return false;
  ordered.sort((left, right) => right.createdAt - left.createdAt);
  const [latest, previous] = ordered;
  return !!latest && latest.createdAt !== previous?.createdAt && latest.version.head_commit_sha === headSha &&
    noteCreatedAt >= latest.createdAt && canUseNoteAt(noteCreatedAt, Date.now());
}

export async function handleAxMrSessionCommand({
  payload, action, publicBaseUrl, projectId, mergeRequestIid, requestedAgent, webhookAuthenticated, webhookDecisionConfig,
  store, sessions, gitlabClient, gitlabUserClientFactory, userAuth,
}: AxMrSessionInput): Promise<Record<string, unknown>> {
  const post = async (body: string) => gitlabClient?.createMergeRequestNote?.({ projectId, mergeRequestIid, body });
  const failureStatus = action === "open" ? "session_open_failed" : "session_url_failed";
  const receipt = webhookAuthenticated || action !== "open" || !store.consumeAxMrSessionNote
    ? undefined
    : await verifyUnsignedSessionNote({ payload, projectId, mergeRequestIid, gitlabClient, webhookDecisionConfig });
  if (!webhookAuthenticated && !receipt) return { status: failureStatus, reason: "gitlab_webhook_auth_required" };
  if (receipt && !canUseNoteAt(receipt.createdAt, Date.now())) {
    return { status: failureStatus, reason: "session_note_stale" };
  }
  let consumed = false;
  const consumeOnce = async () => {
    if (!receipt || consumed) return;
    if (!canUseNoteAt(receipt.createdAt, Date.now())) return "session_note_stale";
    consumed = Boolean(await store.consumeAxMrSessionNote?.(projectId, mergeRequestIid, receipt.noteId));
    if (!consumed) return "session_note_already_consumed";
  };
  const refuse = async (reason: string, message: string) => {
    if (!gitlabClient?.createMergeRequestNote) return { status: failureStatus, reason };
    const rejection = await consumeOnce();
    if (rejection) return { status: failureStatus, reason: rejection };
    await post(message);
    return { status: failureStatus, reason };
  };
  const native = sessions.substrateSessionsAvailable(projectId);
  const runtime = native ? "Substrate" : "AX";
  if (!userAuth.enabled || (action === "open" && !native && !sessions.axSessionsAvailable())) {
    return refuse("oauth_ax_required", "此部署未提供 AX GitLab 登录会话，请联系部署方。");
  }
  const userId = receipt?.authorId ?? payload.user?.id;
  const user = isGitLabId(userId)
    ? await userAuth.authenticateUserId(userId)
    : undefined;
  if (!user || user.id !== userId) {
    return refuse("gitlab_login_required", "请先在 CI Agent 控制台使用发表评论的同一 GitLab 账号登录，再重新执行命令。");
  }
  if (!hasWriteScope(user) || !(await userAuth.hasProjectAccess(user, projectId, DEVELOPER_ACCESS))) {
    return refuse("insufficient_project_access", `操作${runtime} 交互会话需要 GitLab 写入授权及该项目的 Developer 或更高权限。`);
  }

  if (action === "url") {
    const now = new Date().toISOString();
    const active = (await store.listOpenMergeRequestSessions(projectId, mergeRequestIid))
      .filter(({ session, task }) => session.gitlabUserId === user.id && session.expiresAt > now &&
        (savedRunnerRoute(task) === "ax" || (native && isPinnedSubstrateReview(task))))
      .sort((left, right) => right.session.createdAt.localeCompare(left.session.createdAt))[0];
    if (!active) {
      await post(native ? "当前 MR 没有属于你的会话。可用 `/session open` 或任务详情页开启。" : "当前 MR 没有属于你的 AX 会话。可用 `/session open` 或任务详情页开启。");
      return { status: "session_url_posted", active: false };
    }
    const webUrl = `${publicBaseUrl.replace(/\/$/, "")}/web/tasks/${encodeURIComponent(active.task.id)}/terminal`;
    const activeRuntime = savedRunnerRoute(active.task) === "ax" ? "AX" : "Substrate";
    await post(`[打开 ${activeRuntime} 终端](${webUrl})。此链接显示在 MR 评论中且不带 token，连接时须用发表评论的本人 GitLab 账号登录。`);
    return { status: "session_url_posted", taskId: active.task.id, webUrl };
  }

  let taskId: string;
  let webUrl: string;
  try {
    const details = await readAxSessionMergeRequest(gitlabUserClientFactory, user, projectId, mergeRequestIid);
    const headSha = details.sha ?? details.diff_refs?.head_sha;
    const lifecycle = await store.getMergeRequestLifecycle(projectId, mergeRequestIid);
    if (!headSha || details.state !== "opened" || details.iid !== mergeRequestIid ||
        String(details.project_id) !== String(projectId) || lifecycle?.status === "CLOSED") {
      throw new SessionActionError("merge_request_changed", 409, "Merge request closed or head changed; refresh the task");
    }
    const task = native
      ? await store.findSubstrateMergeRequestSessionSource(projectId, mergeRequestIid, headSha, lifecycle?.generation ?? 1)
      : await store.findAxMergeRequestSessionSource(projectId, mergeRequestIid, headSha, lifecycle?.generation ?? 1);
    if (!task) return refuse("no_resumable_context", native ? "当前提交没有已完成的评审，可先执行 `/review`。" : "当前提交没有可恢复的 AX 任务，可先执行 `/review`。");
    if (requestedAgent && requestedAgent !== task.agent) {
      return refuse("session_agent_mismatch", `最近一条可恢复的 MR 任务使用 ${task.agent}，请使用同一 Agent 打开会话。`);
    }
    taskId = task.id;
    const consumeNote = receipt && (async () => {
      if (!(await commentMatchesCurrentDiff({ gitlabClient, projectId, mergeRequestIid }, details, headSha, receipt.createdAt))) {
        throw new SessionActionError("session_note_head_unverified", 409, "Post a new session command for the current merge request revision");
      }
      const rejection = await consumeOnce();
      if (rejection) throw new SessionActionError(rejection, 409, "Post a new command to request a session");
    });
    ({ webUrl } = await openAxTaskSession({ store, sessions, gitlabUserClientFactory }, task, user, "gitlab", consumeNote));
  } catch (error) {
    if (!(error instanceof SessionActionError)) throw error;
    if (receipt && ["session_note_already_consumed", "session_note_stale", "session_note_head_unverified", "gitlab_unavailable"].includes(error.reason)) {
      return { status: failureStatus, reason: error.reason };
    }
    if (error.reason === "task_not_resumable" || error.reason === "merge_request_changed") {
      return refuse(error.reason, native ? "请确认 MR 仍开启，并在当前提交完成一次评审。" : "当前 MR 的最新任务无法恢复 AX 会话，请确认 MR 仍开启并在当前提交执行 `/review`。");
    }
    if (error.reason === "session_owned_by_other_user") {
      return refuse(error.reason, `此任务的 ${runtime} 会话归另一位 GitLab 用户，请由会话所有者关闭。`);
    }
    return refuse(error.reason, `暂时无法开启 ${runtime} 会话，请稍后重试或在控制台查看任务详情。`);
  }

  await post(`${runtime} 交互会话已开启。[打开终端](${webUrl})。此链接显示在 MR 评论中且不带 token，连接时须用发表评论的本人 GitLab 账号登录。`);
  return { status: "session_opened", taskId, webUrl };
}
