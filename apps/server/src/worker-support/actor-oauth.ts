import type { Task } from "@ci-agent/shared";
import type { ActorWriteAuth } from "../actor-identity.ts";

type DeniedAuth = Extract<ActorWriteAuth, { ok: false }>;

const WAIT_MINUTES = 15;

function actorMention(auth: DeniedAuth): string {
  return auth.actor?.username ? `@${auth.actor.username}` : "触发人";
}

function authorizeUrl(task: Task, publicBaseUrl: string): string {
  const returnTo = task.mergeRequest?.webUrl ?? task.issue?.webUrl ?? "";
  const base = `${publicBaseUrl.replace(/\/$/, "")}/api/auth/gitlab/start`;
  return returnTo ? `${base}?returnTo=${encodeURIComponent(returnTo)}` : base;
}

function reasonText(auth: DeniedAuth): string {
  switch (auth.reason) {
    case "no_write_scope":
      return "你的授权缺少仓库写入权限（`write_repository`），请重新授权以获取写入权限。";
    case "unauthorized":
    default:
      return "你尚未授权 CI Agent 使用你的 GitLab 身份提交代码。";
  }
}

function issueWorkspaceRecovery(task: Task, include: boolean): string[] {
  return include && task.issue && task.workspacePath
    ? [
        ``,
        `Agent 已完成的产物保留在 \`${task.workspacePath}\`。普通重新触发不会自动复用；请联系管理员从该目录恢复。`,
      ]
    : [];
}

/** Comment posted when a write task is suspended waiting for the actor to complete OAuth. */
export function actorOAuthPromptComment(task: Task, auth: DeniedAuth, publicBaseUrl: string): string {
  return [
    `### CI Agent 需要你的授权`,
    ``,
    `${actorMention(auth)} ${reasonText(auth)}`,
    ``,
    `为了以**你本人的身份**提交 commit / 创建 MR，请点击下面的链接完成授权：`,
    ``,
    `👉 [点此授权 CI Agent](${authorizeUrl(task, publicBaseUrl)})`,
    ``,
    `任务已挂起等待授权，**${WAIT_MINUTES} 分钟内未完成授权将自动取消**，届时可重新触发。`,
  ].join("\n");
}

/** Comment posted when a suspended write task is auto-cancelled past the deadline. */
export function actorOAuthTimeoutComment(task: Task, auth: DeniedAuth): string {
  void task;
  return [
    `### CI Agent 任务已自动取消`,
    ``,
    `${actorMention(auth)} 未在 ${WAIT_MINUTES} 分钟内完成授权，本次任务已自动取消。`,
    ``,
    `完成授权后可重新触发该任务。`,
  ].join("\n");
}

/** Comment posted when authorization disappears after a write task has started. */
export function actorOAuthExpiredComment(
  task: Task,
  auth: DeniedAuth,
  publicBaseUrl: string,
  includeWorkspaceRecovery = false,
): string {
  return [
    `### CI Agent 写入授权已失效`,
    ``,
    `${actorMention(auth)} ${reasonText(auth)}`,
    ``,
    `为避免改用机器人身份写入，本次任务已终止，未继续执行后续 push 或创建 MR。`,
    ...issueWorkspaceRecovery(task, includeWorkspaceRecovery),
    ``,
    `👉 [重新授权 CI Agent](${authorizeUrl(task, publicBaseUrl)})`,
    ``,
    `授权完成后请重新触发该任务。`,
  ].join("\n");
}

/** Comment posted when GitLab cannot validate authorization at the final write boundary. */
export function actorOAuthUnavailableComment(task: Task, includeWorkspaceRecovery = false): string {
  return [
    `### CI Agent 暂时无法验证写入授权`,
    ``,
    `GitLab 鉴权连续两次暂时不可用。为避免改用机器人身份写入，本次任务已终止。`,
    ...issueWorkspaceRecovery(task, includeWorkspaceRecovery),
    ``,
    `请稍后重新触发该任务。`,
  ].join("\n");
}
