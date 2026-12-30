import { isPinnedSubstrateReview, savedRunnerRoute } from "../runner-route.ts";
import { SessionManager } from "../session.ts";
import { noteIdFromPayload } from "./task-enqueue.ts";
import { issueFromPayload, mergeRequestFromPayload, projectFromPayload } from "@ci-agent/gitlab";
import type { ServerAppDependencies } from "../app.ts";
import type { SessionAttachDetails } from "../session.ts";
import { isDockerSessionSource, SessionActionError } from "../store.ts";
import { hasWriteScope, type GitLabUserAuth } from "./gitlab-user-auth.ts";
import { DEVELOPER_ACCESS } from "./route-access.ts";
import type { ContextClearScope, MergeRequestLifecycle, TaskStore } from "../store.ts";
import type { AgentName, GitLabWebhookPayload, ReviewScope, SlashCommand, SlashHelpTopic, TriggerType } from "@ci-agent/shared";

export function triggerFromCommand(command: SlashCommand): TriggerType {
  if (command.kind === "help") {
    throw new Error("/help does not create tasks");
  }
  if (command.kind === "clear_context") {
    throw new Error("/clear-context does not create tasks");
  }
  if (command.kind === "review") {
    return "SLASH_REVIEW";
  }
  if (command.kind === "fix") {
    return "SLASH_FIX";
  }
  if (command.kind === "batch") {
    return "SLASH_BATCH";
  }
  if (command.kind === "ci-rebase") {
    return "CI_REBASE";
  }
  if (command.kind === "ci-commits") {
    return "CI_COMMITS";
  }
  if (command.kind === "session") {
    return command.action === "open" ? "SESSION_OPEN" : "SESSION_CLOSE";
  }
  if (command.kind === "ask") {
    return "SESSION_ASK";
  }
  if (command.kind === "issue-plan") return "ISSUE_ASSIGNED_PLAN";
  if (command.kind === "plan") {
    return command.action === "revise" ? "ISSUE_PLAN_REVISED" : "ISSUE_PLAN_APPROVED_IMPLEMENTATION";
  }
  return command.kind === "cancel" ? "SESSION_CLOSE" : "SLASH_REVIEW";
}

export function agentFromCommand(command: SlashCommand): AgentName | undefined {
  return "agent" in command ? command.agent : undefined;
}

export type SessionOpenContext =
  | { ok: true; generation: number; containerId: string; workspacePath: string }
  | { ok: false; reason: "no_resumable_context" };

export function sessionOpenContextFromLifecycle(lifecycle: MergeRequestLifecycle | undefined): SessionOpenContext {
  if (
    lifecycle?.status !== "OPEN" ||
    !lifecycle.containerId.trim() ||
    !lifecycle.workspacePath.trim()
  ) {
    return { ok: false, reason: "no_resumable_context" };
  }
  return {
    ok: true,
    generation: lifecycle.generation,
    containerId: lifecycle.containerId,
    workspacePath: lifecycle.workspacePath,
  };
}

export const reviewScopes = new Set<ReviewScope>(["diff", "full"]);

export async function handleHelpCommand(input: {
  command: Extract<SlashCommand, { kind: "help" }>;
  payload: GitLabWebhookPayload;
  gitlabClient: ServerAppDependencies["gitlabClient"];
}): Promise<Record<string, unknown>> {
  const project = projectFromPayload(input.payload);
  const issue = helpIssueFromPayload(input.payload);

  if (issue) {
    if (!input.gitlabClient?.createIssueNote) {
      return { status: "help_skipped", reason: "issue_note_writeback_unavailable" };
    }
    await input.gitlabClient.createIssueNote({
      projectId: project.id,
      issueIid: issue.iid,
      body: formatIssueHelpNote(input.command.topic),
    });
    return { status: "help_posted", target: "issue" };
  }

  const mergeRequest = helpMergeRequestFromPayload(input.payload);
  if (mergeRequest) {
    if (!input.gitlabClient?.createMergeRequestNote) {
      return { status: "help_skipped", reason: "merge_request_note_writeback_unavailable" };
    }
    await input.gitlabClient.createMergeRequestNote({
      projectId: project.id,
      mergeRequestIid: mergeRequest.iid,
      body: formatMergeRequestHelpNote(input.command.topic),
    });
    return { status: "help_posted", target: "merge_request" };
  }

  return { status: "help_skipped", reason: "unsupported_help_target" };
}

export async function handleClearContextCommand(input: {
  command: Extract<SlashCommand, { kind: "clear_context" }>;
  payload: GitLabWebhookPayload;
  store: TaskStore;
  gitlabClient: ServerAppDependencies["gitlabClient"];
}): Promise<Record<string, unknown>> {
  const project = projectFromPayload(input.payload);
  const noteId = noteIdFromPayload(input.payload);
  const markerInput = {
    projectId: project.id,
    scope: input.command.scope,
    actorUsername: input.payload.user?.username,
    gitlabNoteId: noteId === "unknown" ? undefined : noteId,
  };
  const issue = helpIssueFromPayload(input.payload);
  if (issue) {
    const marker = await input.store.createContextClearMarker({
      ...markerInput,
      issueIid: issue.iid,
    });
    await input.gitlabClient?.createIssueNote?.({
      projectId: project.id,
      issueIid: issue.iid,
      body: formatContextClearedNote("Issue", input.command.scope),
    });
    return { status: "context_cleared", target: "issue", scope: input.command.scope, markerId: marker.id };
  }

  const mergeRequest = helpMergeRequestFromPayload(input.payload);
  if (mergeRequest) {
    const marker = await input.store.createContextClearMarker({
      ...markerInput,
      mergeRequestIid: mergeRequest.iid,
    });
    await input.gitlabClient?.createMergeRequestNote?.({
      projectId: project.id,
      mergeRequestIid: mergeRequest.iid,
      body: formatContextClearedNote("MR", input.command.scope),
    });
    return { status: "context_cleared", target: "merge_request", scope: input.command.scope, markerId: marker.id };
  }

  return { status: "context_clear_skipped", reason: "unsupported_clear_context_target" };
}

export async function handleSessionUrlCommand(input: {
  payload: GitLabWebhookPayload;
  store: TaskStore;
  gitlabClient: ServerAppDependencies["gitlabClient"];
  sessions: SessionManager;
}): Promise<Record<string, unknown>> {
  const project = projectFromPayload(input.payload);
  const mergeRequest = helpMergeRequestFromPayload(input.payload);
  if (!mergeRequest) {
    return { status: "session_url_skipped", reason: "unsupported_session_target" };
  }
  if (!input.gitlabClient?.createMergeRequestNote) {
    return { status: "session_url_skipped", reason: "merge_request_note_writeback_unavailable" };
  }
  const activeSession = await resolveLiveMergeRequestSession({
    projectId: project.id,
    mergeRequestIid: mergeRequest.iid,
    store: input.store,
    sessions: input.sessions,
  });
  if (!activeSession) {
    await input.gitlabClient.createMergeRequestNote({
      projectId: project.id,
      mergeRequestIid: mergeRequest.iid,
      body: formatNoActiveSessionNote(),
    });
    return { status: "session_url_posted", active: false };
  }
  await input.gitlabClient.createMergeRequestNote({
    projectId: project.id,
    mergeRequestIid: mergeRequest.iid,
    body: formatSessionUrlNote(activeSession.details),
  });
  return { status: "session_url_posted", taskId: activeSession.taskId };
}

/**
 * Resolves the agent an `/ask` runs on when the MR has a live interactive
 * session. The ask task shares that session's retained container; creating it
 * for a different agent would make the worker recreate the container and tear
 * down the terminal someone is typing in.
 *
 * - No `--agent`: bind to the session's agent (not the deployment default,
 *   which may have been switched in the console since the session opened).
 * - `--agent` equal to the session's agent: proceed.
 * - `--agent` different: refuse, same as `/session open --agent X`.
 *
 * `fromSession` is true only when a LIVE session supplied the agent. The
 * fallback (no session on the MR) resolves `requestedAgent ?? defaultAgent`,
 * which is a default like any other and stays subject to preference obey at
 * the launch gate; the session-bound agent does not.
 */
export async function resolveAskAgent(input: {
  payload: GitLabWebhookPayload;
  store: TaskStore;
  gitlabClient: ServerAppDependencies["gitlabClient"];
  sessions: SessionManager;
  requestedAgent?: AgentName;
  defaultAgent: AgentName;
}): Promise<
  | { agent: AgentName; fromSession: boolean }
  | { refused: Record<string, unknown> }
> {
  const fallback = { agent: input.requestedAgent ?? input.defaultAgent, fromSession: false };
  const project = projectFromPayload(input.payload);
  const mergeRequest = helpMergeRequestFromPayload(input.payload);
  if (!mergeRequest) return fallback;
  const activeSession = await resolveLiveMergeRequestSession({
    projectId: project.id,
    mergeRequestIid: mergeRequest.iid,
    store: input.store,
    sessions: input.sessions,
  });
  if (!activeSession) return fallback;
  if (!input.requestedAgent || input.requestedAgent === activeSession.agent) {
    return { agent: activeSession.agent, fromSession: true };
  }
  await input.gitlabClient?.createMergeRequestNote?.({
    projectId: project.id,
    mergeRequestIid: mergeRequest.iid,
    body: formatSessionAgentMismatchNote(activeSession.agent, input.requestedAgent),
  });
  return {
    refused: {
      status: "ask_skipped",
      reason: "active_session_agent_mismatch",
      taskId: activeSession.taskId,
      activeAgent: activeSession.agent,
      requestedAgent: input.requestedAgent,
    },
  };
}

export async function handleExistingSessionOpenCommand(input: {
  payload: GitLabWebhookPayload;
  store: TaskStore;
  gitlabClient: ServerAppDependencies["gitlabClient"];
  sessions: SessionManager;
  /** `--agent` from the command; a live session on another agent is not reusable. */
  requestedAgent?: AgentName;
}): Promise<Record<string, unknown> | undefined> {
  const project = projectFromPayload(input.payload);
  const mergeRequest = helpMergeRequestFromPayload(input.payload);
  if (!mergeRequest) return undefined;
  const activeSession = await resolveLiveMergeRequestSession({
    projectId: project.id,
    mergeRequestIid: mergeRequest.iid,
    store: input.store,
    sessions: input.sessions,
  });
  if (!activeSession) return undefined;
  if (input.requestedAgent && input.requestedAgent !== activeSession.agent) {
    // Reusing would hand back a link to the OLD agent's terminal while
    // reporting success. Killing that terminal from here is also wrong — an
    // operator may be typing in it. Refuse and say what to do.
    await input.gitlabClient?.createMergeRequestNote?.({
      projectId: project.id,
      mergeRequestIid: mergeRequest.iid,
      body: formatSessionAgentMismatchNote(activeSession.agent, input.requestedAgent),
    });
    return {
      status: "session_open_skipped",
      reason: "active_session_agent_mismatch",
      taskId: activeSession.taskId,
      activeAgent: activeSession.agent,
      requestedAgent: input.requestedAgent,
    };
  }
  // Self-healing terminal state (a previous review review): sessions.open() may have
  // succeeded while the follow-up COMPLETED write hit a transient DB error,
  // leaving a live session behind a PENDING task — and startup recovery
  // excludes session commands, so nothing else ever repairs it. The reuse
  // branch returns early before the takeover logic in the webhook handler,
  // so it must backfill the terminal state itself. Let a failed write
  // propagate (same convention as the open path's FAILED write): the webhook
  // 500s and the next GitLab redelivery retries the backfill.
  //
  // The write must stay conditional on PENDING (a previous review): an MR close
  // or /session cancel racing this redelivery conditionally moves the task to
  // CANCELLED and tears the session down. An unconditional write would
  // resurrect it as COMPLETED and publish a link to a dying session.
  //
  // Conditioning on PENDING alone is not enough (a previous review): the MR close
  // handler records the CLOSED lifecycle before cancelActiveMergeRequestTasks
  // flips this task to CANCELLED, so a redelivery landing inside that window
  // still finds a PENDING row and writes COMPLETED — a status the cancel sweep
  // (PENDING/RUNNING only) will never touch again — and then publishes a
  // WebTTY link for a session the close is tearing down. Gate the write on the
  // MR lifecycle not being CLOSED as well, and re-confirm the session is still
  // live before publishing the link. When the conditional write finds no
  // eligible row, re-resolve the live session and only keep reusing it if it is
  // still live and terminally COMPLETED; otherwise report no reusable session
  // so the caller falls through to the regular open path (which re-checks the
  // MR lifecycle) and no link is published here.
  const reusedTask = await input.store.getTask(activeSession.taskId);
  if (reusedTask?.status === "PENDING") {
    await input.store.addLog(activeSession.taskId, "system", "Interactive session already open").catch(() => undefined);
    const backfilled = await input.store.updateTaskIfStatusAndMergeRequestLifecycleNotClosed(
      activeSession.taskId,
      "PENDING",
      project.id,
      mergeRequest.iid,
      {
        status: "COMPLETED",
        completedAt: new Date().toISOString(),
      },
    );
    const stillLive = await resolveLiveMergeRequestSession({
      projectId: project.id,
      mergeRequestIid: mergeRequest.iid,
      store: input.store,
      sessions: input.sessions,
    });
    if (!stillLive || stillLive.taskId !== activeSession.taskId) return undefined;
    if (!backfilled) {
      const currentTask = await input.store.getTask(activeSession.taskId);
      if (currentTask?.status !== "COMPLETED") return undefined;
    }
    activeSession.details = stillLive.details;
  }
  await input.gitlabClient?.createMergeRequestNote?.({
    projectId: project.id,
    mergeRequestIid: mergeRequest.iid,
    body: formatSessionUrlNote(activeSession.details),
  });
  return {
    status: "session_opened",
    reused: true,
    taskId: activeSession.taskId,
    webUrl: activeSession.details.webUrl,
    cliCommand: activeSession.details.cliCommand,
    ...(activeSession.details.waitingForAttach ? { waitingForAttach: true } : {}),
  };
}

export async function sessionCommandOwner(
  userAuth: Pick<GitLabUserAuth, "enabled" | "authenticateUserId" | "hasProjectAccess">,
  webhookAuthenticated: boolean, commenterId: number | undefined, ownerId: number | undefined, projectId: number,
) {
  if (!webhookAuthenticated || !userAuth.enabled || ownerId === undefined || ownerId !== commenterId) return;
  const user = await userAuth.authenticateUserId(ownerId);
  if (user?.id === ownerId && hasWriteScope(user) && await userAuth.hasProjectAccess(user, projectId, DEVELOPER_ACCESS)) return user;
}

export async function handleSessionCloseCommand(input: {
  payload: GitLabWebhookPayload;
  store: TaskStore;
  gitlabClient: ServerAppDependencies["gitlabClient"];
  sessions: SessionManager;
  webhookAuthenticated: boolean;
  userAuth: Pick<GitLabUserAuth, "enabled" | "authenticateUserId" | "hasProjectAccess">;
}): Promise<Record<string, unknown>> {
  const project = projectFromPayload(input.payload);
  const mergeRequest = helpMergeRequestFromPayload(input.payload);
  if (!mergeRequest) {
    return { status: "session_close_skipped", reason: "unsupported_session_target" };
  }
  const now = new Date();
  const openSession = await input.store.resolveLatestOpenMergeRequestSession(
    project.id,
    mergeRequest.iid,
    now.toISOString(),
  );
  if (!openSession) {
    await input.gitlabClient?.createMergeRequestNote?.({
      projectId: project.id,
      mergeRequestIid: mergeRequest.iid,
      body: formatNoActiveSessionNote(),
    });
    return { status: "session_close_skipped", reason: "no_active_session" };
  }
  if (isPinnedSubstrateReview(openSession.task) || isDockerSessionSource(openSession.task)) {
    const user = await sessionCommandOwner(input.userAuth, input.webhookAuthenticated, input.payload.user?.id, openSession.session.gitlabUserId, project.id);
    if (!user) {
      return { status: "session_close_skipped", reason: "oauth_session_owner_required" };
    }
    try {
      await input.sessions.closeForUser(openSession.task.id, openSession.session.id, user, "gitlab");
    } catch (error) {
      if (!(error instanceof SessionActionError)) throw error;
      return { status: "session_close_skipped", reason: error.reason };
    }
  } else if (savedRunnerRoute(openSession.task) === "ax" && openSession.session.gitlabUserId !== undefined) {
    await input.gitlabClient?.createMergeRequestNote?.({
      projectId: project.id,
      mergeRequestIid: mergeRequest.iid,
      body: "请使用会话所属的 GitLab 账号在 CI Agent 控制台关闭 AX 会话。",
    });
    return { status: "session_close_skipped", reason: "oauth_session_owner_required" };
  } else await input.sessions.close(openSession.task.id);
  await input.gitlabClient?.createMergeRequestNote?.({
    projectId: project.id,
    mergeRequestIid: mergeRequest.iid,
    body: "已关闭当前 MR 的交互会话。",
  });
  return { status: "session_closed", taskId: openSession.task.id };
}

export async function resolveLiveMergeRequestSession(input: {
  projectId: number;
  mergeRequestIid: number;
  store: TaskStore;
  sessions: SessionManager;
}): Promise<{ taskId: string; agent: AgentName; details: SessionAttachDetails } | undefined> {
  const now = new Date();
  const openSession = await input.store.resolveLatestOpenMergeRequestSession(
    input.projectId,
    input.mergeRequestIid,
    now.toISOString(),
  );
  if (!openSession || isPinnedSubstrateReview(openSession.task) || isDockerSessionSource(openSession.task) ||
      (savedRunnerRoute(openSession.task) === "ax" && openSession.session.gitlabUserId !== undefined)) {
    return undefined;
  }
  if (!hasLiveSessionProcess(input.sessions, openSession.task.id)) {
    return undefined;
  }
  const details = input.sessions.getAttachDetails(openSession.task.id);
  if (!details) {
    return undefined;
  }
  return { taskId: openSession.task.id, agent: openSession.task.agent, details };
}

function hasLiveSessionProcess(sessions: SessionManager, taskId: string): boolean {
  return sessions.hasActiveProcess(taskId)
    || (typeof sessions.hasPendingProcess === "function" && sessions.hasPendingProcess(taskId));
}

export function helpIssueFromPayload(payload: GitLabWebhookPayload): ReturnType<typeof issueFromPayload> | undefined {
  if (payload.issue || hasObjectAttributeIssueShape(payload)) {
    return issueFromPayload(payload);
  }
  return undefined;
}

export function helpMergeRequestFromPayload(
  payload: GitLabWebhookPayload,
): ReturnType<typeof mergeRequestFromPayload> | undefined {
  if (payload.merge_request || hasObjectAttributeMergeRequestShape(payload)) {
    return mergeRequestFromPayload(payload);
  }
  return undefined;
}

export function hasObjectAttributeIssueShape(payload: GitLabWebhookPayload): boolean {
  const attributes = payload.object_attributes;
  return typeof attributes?.iid === "number" && !hasObjectAttributeMergeRequestShape(payload);
}

export function hasObjectAttributeMergeRequestShape(payload: GitLabWebhookPayload): boolean {
  const attributes = payload.object_attributes;
  return typeof attributes?.iid === "number" &&
    typeof attributes.source_branch === "string" &&
    typeof attributes.target_branch === "string";
}

type HelpContext = "Issue" | "Merge Request";

interface HelpEntry {
  summary: string;
  context: string;
  permission: string;
  task: string;
  usage: string[];
  options?: string[];
  examples: string[];
  effects: string;
  limitation?: string;
}

const HELP_ENTRIES: Record<string, HelpEntry> = {
  review: {
    summary: "重新审查 MR。", context: "Merge Request", permission: "可发表评论", task: "是",
    usage: ["/review [--agent <agent>] [--scope diff|full] [--integration|--no-integration] [审查重点]"],
    options: ["`--scope` 选择 diff 或完整上下文。", "`--integration` / `--no-integration` 控制联调验证。", "`--agent` 选择 Runner。", "选项之后的文字作为本次审查重点（可多行），不写则为普通全面审查；`--` 后的内容一律作为审查重点。"],
    examples: ["/review", "/review --scope full", "/review 重点看权限校验和并发写入", "/review --agent codex --integration 验证登录流程"], effects: "创建并入队一个审查任务；写了审查重点时，Agent 会优先围绕它审查。",
  },
  fix: {
    summary: "按要求修复 MR。", context: "Merge Request", permission: "Developer 及以上", task: "是",
    usage: ["/fix [--agent <agent>] [--no-plan] [--no-inherit-context] <要求>"],
    options: ["`--no-plan` 跳过计划直接实施。", "`--no-inherit-context` 不继承旧上下文。", "`--agent` 选择 Runner。", "`--` 后的内容一律作为要求正文。"],
    examples: ["/fix 修复失败的单元测试", "/fix --no-plan -- 修正文档中的 --help 示例"], effects: "默认创建修复计划任务；`--no-plan` 会直接修改并推送 MR source branch。",
  },
  batch: {
    summary: "按清单批量处理 MR。", context: "Merge Request", permission: "Developer 及以上", task: "是",
    usage: ["/batch [--agent <agent>] [--no-plan] [--no-inherit-context]", "- [ ] 第一项", "- [ ] 第二项"],
    options: ["支持 `/fix` 的 `--agent`、`--no-plan`、`--no-inherit-context` 和 `--`。"], examples: ["/batch --no-plan\n- [ ] 更新实现\n- [ ] 补充测试"], effects: "默认创建批量计划任务；`--no-plan` 会直接实施并推送。",
  },
  "ci-rebase": {
    summary: "将 MR source branch rebase 到 target branch。", context: "Merge Request", permission: "Developer 及以上", task: "是",
    usage: ["/ci-rebase [--agent <agent>] [--no-inherit-context]"], examples: ["/ci-rebase --no-inherit-context"], effects: "创建 rebase 任务，成功后推送 MR source branch。",
  },
  "ci-commits": {
    summary: "按逻辑合理合并或拆分 MR 提交并整理 commit message，保持最终代码内容不变后 force push（可选 `--rebase` 顺带变基到目标分支）。", context: "Merge Request", permission: "Developer 及以上", task: "是",
    usage: ["/ci-commits [--rebase] [--agent <agent>] [--no-inherit-context] [整理要求]"], examples: ["/ci-commits", "/ci-commits --rebase", "/ci-commits 按组件实现和单元测试拆分为两个提交"], effects: "创建提交整理任务，由 coding agent 使用 git 整理提交历史（默认保留原 merge-base 并校验最终代码树与原 HEAD 一致；指定 `--rebase` 时顺带变基到目标分支最新提交），完成后使用 `--force-with-lease` 推送 MR source branch。",
  },
  plan: {
    summary: "管理 Issue 或 MR 的计划。", context: "Issue 或 Merge Request", permission: "因动作而异", task: "因动作而异",
    usage: ["/plan status", "/plan --agent addon-agy [规划重点]", "/plan revise [--no-inherit-context] <反馈>", "/plan approve"],
    options: ["可发表评论的成员可在尚无计划的 Issue 中指定 AGY 生成首份只读计划。该计划不支持修订、批准实施或推送。"],
    examples: ["/plan status", "/help plan approve"], effects: "查询、生成、修订或批准当前目标的计划。",
  },
  "plan status": {
    summary: "查看当前计划状态。", context: "Issue 或 Merge Request", permission: "可发表评论", task: "否",
    usage: ["/plan status"], examples: ["/plan status"], effects: "只回写计划状态，不启动 Runner。",
  },
  "plan revise": {
    summary: "根据反馈生成或修订计划。", context: "Issue 或 Merge Request", permission: "可发表评论", task: "是",
    usage: ["/plan revise [--no-inherit-context] <反馈>", "/plan --agent codex revise <反馈>"],
    options: ["Issue 可在 `revise` 前指定 `--agent codex`，已有计划需沿用原 Agent。", "`--no-inherit-context` 不继承上一次计划上下文。"],
    examples: ["/plan revise 增加回滚方案"], effects: "创建计划修订任务并回写新的审批入口。",
  },
  "plan approve": {
    summary: "批准最新计划并开始实施。", context: "Issue 或 Merge Request", permission: "Developer 及以上", task: "是",
    usage: ["/plan approve [--no-inherit-context]"], examples: ["/plan approve"], effects: "批准最新可审批计划并创建实施任务；Issue 实施完成后会创建 Draft MR。",
  },
  session: {
    summary: "管理 MR 的交互式 Agent 会话。", context: "Merge Request", permission: "Docker 任务终端和 Substrate 需本人 GitLab 登录、写入授权及 Developer 或更高权限", task: "仅 Docker open",
    usage: ["/session open [--agent <agent>]", "/session url", "/session close"], examples: ["/help session open"],
    effects: "打开、查询或关闭 MR 会话。任务终端由所有者操作，查询链接和关闭命令要求启用签名 Webhook。", limitation: "需部署启用 WebTTY 会话能力。",
  },
  "session open": {
    summary: "打开或恢复交互式 Agent 会话。", context: "Merge Request", permission: "Docker 任务终端和 Substrate 需本人 GitLab 登录、写入授权及 Developer 或更高权限", task: "仅 Docker",
    usage: ["/session open [--agent codex|claude|opencode|addon-ID]"], examples: ["/session open --agent codex"],
    effects: "启用签名 Webhook 后，所有者可以恢复已开启的 Docker 任务终端。Substrate 使用当前提交的评审任务。任务终端链接不带 token，连接时校验本人登录与会话归属。", limitation: "需部署启用 WebTTY 会话能力。",
  },
  "session url": {
    summary: "重新获取当前会话入口。", context: "Merge Request", permission: "Docker 任务终端和 Substrate 需会话所有者登录、写入授权及 Developer 或更高权限", task: "否",
    usage: ["/session url"], examples: ["/session url"], effects: "任务终端在 MR 评论中重发不带 token 的 WebTTY 链接。", limitation: "任务终端需启用签名 Webhook。没有活动会话时只返回提示。",
  },
  "session close": {
    summary: "关闭当前交互式会话。", context: "Merge Request", permission: "评论创建的 Docker 会话需可发表评论。Docker 任务终端和 Substrate 需会话所有者登录、写入授权及 Developer 或更高权限", task: "否",
    usage: ["/session close"], examples: ["/session close"], effects: "停止当前会话。任务终端需启用签名 Webhook，所有者也可在任务终端页关闭会话。",
  },
  ask: { summary: "向 MR 的 Agent 提问。", context: "Merge Request", permission: "可发表评论", task: "是", usage: ["/ask [--agent <agent>] <问题>"], options: ["正文开始后出现的 `--help` 按普通文字处理。", "`--` 后的内容一律作为问题正文。"], examples: ["/ask 为什么这个测试失败？"], effects: "在活动会话或新任务中请求回答。" },
  "clear-context": { summary: "清理后续任务的上下文继承。", context: "Issue 或 Merge Request", permission: "可发表评论", task: "否", usage: ["/clear-context [fix|all]"], options: ["默认 `all`；`fix` 仅清理修复/计划上下文。"], examples: ["/clear-context fix"], effects: "写入清理标记，不启动 Runner。" },
  cancel: { summary: "关闭 MR lifecycle 并取消活动任务。", context: "Merge Request", permission: "可发表评论", task: "否", usage: ["/cancel"], examples: ["/cancel"], effects: "取消活动任务、关闭会话并停止保留容器。" },
  help: { summary: "查看命令索引或详细说明。", context: "Issue 或 Merge Request", permission: "可发表评论", task: "否", usage: ["/help", "/help <命令> [动作]", "/<命令> --help"], examples: ["/help fix", "/help plan approve", "/session open --help"], effects: "只回写一条帮助 note，不鉴权写权限、不启动任务或改变状态。" },
};

const ISSUE_HELP_INDEX = ["plan", "clear-context", "help"];
const MR_HELP_INDEX = ["review", "fix", "batch", "ci-rebase", "ci-commits", "plan", "session", "ask", "clear-context", "cancel", "help"];
const HELP_INDEX_USAGE: Partial<Record<string, string>> = {
  plan: "/plan status`, `/plan revise`, `/plan approve",
  session: "/session open`, `/session url`, `/session close",
};

export function formatIssueHelpNote(topic?: SlashHelpTopic): string {
  return formatHelpNote("Issue", topic);
}

export function formatMergeRequestHelpNote(topic?: SlashHelpTopic): string {
  return formatHelpNote("Merge Request", topic);
}

function formatHelpNote(context: HelpContext, topic?: SlashHelpTopic): string {
  if (!topic) return formatHelpIndex(context);
  if (topic.command === "unknown") {
    const query = topic.query.replace(/`/g, "\\`");
    return ["### CI Agent 帮助", "", `未找到帮助主题：\`${query}\`。`, "", "可查询主题：", ...Object.keys(HELP_ENTRIES).map((key) => `- \`${key}\``), "", "使用 `/help <命令> [动作]` 查看详情。"].join("\n");
  }
  const key = "action" in topic && topic.action ? `${topic.command} ${topic.action}` : topic.command;
  const entry = HELP_ENTRIES[key];
  if (!entry) return formatHelpIndex(context);
  return [
    `### CI Agent 帮助：/${key}`,
    "",
    entry.summary,
    "",
    `- 适用上下文：${entry.context}`,
    `- 最低权限：${entry.permission}`,
    `- 启动 Runner 任务：${entry.task}`,
    "",
    "用法：",
    ...entry.usage.flatMap(formatHelpExample),
    ...(entry.options ? ["", "选项：", ...entry.options.map((line) => `- ${line}`)] : []),
    "",
    "示例：",
    ...entry.examples.flatMap(formatHelpExample),
    "",
    `关键副作用：${entry.effects}`,
    ...(entry.limitation ? ["", `> 限制：${entry.limitation}`] : []),
    "",
    `当前查询位置：${context}。帮助可以跨上下文查询，但命令只能在“适用上下文”中执行。`,
  ].join("\n");
}

function formatHelpExample(value: string): string[] {
  return value.includes("\n") ? ["```text", value, "```"] : [`- \`${value}\``];
}

function formatHelpIndex(context: HelpContext): string {
  const keys = context === "Issue" ? ISSUE_HELP_INDEX : MR_HELP_INDEX;
  return [
    "### CI Agent 帮助",
    "",
    `当前上下文：${context}。`,
    "",
    "可用命令：",
    ...keys.map((key) => `- \`${HELP_INDEX_USAGE[key] ?? `/${key}`}\`：${HELP_ENTRIES[key]!.summary}`),
    "",
    "使用 `/<命令> --help` 或 `/help <命令> [动作]` 查看用途、权限、选项、示例和副作用。",
    "帮助请求只发送说明，不会启动 Runner 任务或改变目标状态。",
  ].join("\n");
}

export function formatContextClearedNote(target: "Issue" | "MR", scope: ContextClearScope): string {
  const scopeText = scope === "all" ? "全部" : "修复/计划";
  return [
    "### CI Agent 上下文继承已清理",
    "",
    `目标：当前 ${target}。`,
    `范围：${scopeText}。`,
    "",
    "后续匹配范围内的新任务不会继承本次清理之前的 runner/agent 上下文；新任务完成后会从新的上下文继续继承。",
  ].join("\n");
}

export function formatSessionAgentMismatchNote(activeAgent: AgentName, requestedAgent: AgentName): string {
  return [
    "### CI Agent 会话未切换",
    "",
    `当前 MR 已有一个 **${activeAgent}** 交互会话在运行，无法直接切换到 **${requestedAgent}**。`,
    "",
    "先执行 `/session close` 关闭现有会话，再带 `--agent " + requestedAgent + "` 重试。",
    "或者去掉 `--agent`：`/session url` 取回现有会话链接，`/ask` 则在当前会话的 Agent 上提问。",
  ].join("\n");
}

export function formatSessionUrlNote(details: Pick<SessionAttachDetails, "webUrl" | "cliCommand" | "itermUrl" | "waitingForAttach">): string {
  const lines = [
    details.waitingForAttach ? "通过 GitLab 登录后首次连接 WebTTY 将启动 Agent：" : "当前 MR 有一个可用的交互会话：",
    "",
    `WebTTY：${details.webUrl}`,
    "",
  ];
  if (details.itermUrl) {
    lines.push(`iTerm：${details.itermUrl}`, "");
  }
  if (details.cliCommand) lines.push("CLI：", "```bash", details.cliCommand, "```");
  return lines.join("\n");
}

export function formatNoActiveSessionNote(): string {
  return "当前 MR 没有可用的交互会话。请先使用 `/session open` 打开一个新会话。";
}

export function formatNoResumableSessionOpenNote(): string {
  return [
    "当前 MR 没有可恢复的 Codex 会话上下文。",
    "",
    "请先让 bot 完成一次 MR 任务，确保该任务保留了 runner 容器和工作目录；否则 `/session open` 不会启动一个空的全新会话来假装恢复成功。",
  ].join("\n");
}
